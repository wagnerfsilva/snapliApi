#!/usr/bin/env node

/**
 * Snapli - Reprocessar fotos de um evento afetadas por instabilidade do banco
 *
 * Grupos tratados:
 *   A) Callback perdido: foto 'pending'/'failed' no banco, mas a marca d'agua ja existe
 *      no S3. Reprocessa re-gravando o original no S3 (copia para si mesmo), o que
 *      dispara a Lambda pelo gatilho normal s3:ObjectCreated:*.
 *   C) Original no S3 sem registro no banco (INSERT falhou). Reenvia o arquivo pela API
 *      (/photos/upload), que cria o registro e dispara a Lambda.
 *   B) Fila abandonada: 'pending' sem marca d'agua ha mais de --stale-min minutos. O evento
 *      S3 dessas fotos nunca chegou a Lambda (ex.: criadas enquanto a simultaneidade
 *      reservada era 0), entao nao serao processadas sozinhas. Mesmo tratamento do grupo A.
 * Fotos 'pending' sem marca d'agua e mais novas que --stale-min estao na fila e NAO sao tocadas.
 *
 * Uso:
 *   LOGIN=... SENHA=... node reprocess-event.js <eventId>              # plano (nao altera nada)
 *   LOGIN=... SENHA=... node reprocess-event.js <eventId> --execute    # executa A, B e C
 *   ... --only=A | --only=B | --only=C   executa so um grupo (ex.: --only=AB)
 *   ... --verify                     mostra o status atual do que ja foi reprocessado
 *
 * Opcoes: --min-age=15 (min)  --stale-min=20 (min)  --batch=40  --pause=20 (s)  --max-queue=50  --force
 * Credenciais AWS: snapliApi/.env. Login da API: variaveis LOGIN e SENHA.
 */

const fs = require('fs');
const os = require('os');
const path = require('path');

const API_ROOT = path.resolve(__dirname, '../..');
require(path.join(API_ROOT, 'node_modules/dotenv')).config({ path: path.join(API_ROOT, '.env') });
const {
    S3Client, ListObjectsV2Command, HeadObjectCommand, GetObjectCommand, CopyObjectCommand
} = require(path.join(API_ROOT, 'node_modules/@aws-sdk/client-s3'));
const fetch = require('node-fetch');
const FormData = require('form-data');

const args = process.argv.slice(2);
const flag = name => args.find(a => a === `--${name}` || a.startsWith(`--${name}=`));
const opt = (name, def) => { const f = flag(name); return f && f.includes('=') ? f.split('=')[1] : def; };

const EVENT_ID = args.find(a => !a.startsWith('--'));
const EXECUTE = !!flag('execute');
const VERIFY = !!flag('verify');
const FORCE = !!flag('force');
const ONLY = (opt('only', 'ABC') || 'ABC').toUpperCase();
const MIN_AGE_MIN = Number(opt('min-age', 15));
const STALE_MIN = Number(opt('stale-min', 20));
const BATCH = Number(opt('batch', 40));
const PAUSE_S = Number(opt('pause', 20));
const MAX_QUEUE = Number(opt('max-queue', 50));

const API_URL = process.env.API_URL_OVERRIDE || 'https://snapliapi-production.up.railway.app/api';
const BUCKET_ORIG = process.env.S3_BUCKET_ORIGINAL;
const BUCKET_WM = process.env.S3_BUCKET_WATERMARKED;
const STATE_FILE = path.join(os.tmpdir(), `snapli-reprocess-${EVENT_ID}.json`);
const RETRIGGER_GUARD_MIN = 30;

const s3 = new S3Client({ region: process.env.AWS_REGION || 'us-east-1' });
const sleep = ms => new Promise(r => setTimeout(r, ms));
const ageMin = d => (Date.now() - new Date(d).getTime()) / 60000;
const log = (...m) => console.log(...m);

const loadState = () => (fs.existsSync(STATE_FILE) ? JSON.parse(fs.readFileSync(STATE_FILE, 'utf8')) : { copied: {}, reuploaded: {} });
const saveState = s => fs.writeFileSync(STATE_FILE, JSON.stringify(s, null, 2));

async function login() {
    if (!process.env.LOGIN || !process.env.SENHA) throw new Error('Defina LOGIN e SENHA (admin/fotografo do evento)');
    const r = await fetch(`${API_URL}/auth/login`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ email: process.env.LOGIN, password: process.env.SENHA })
    });
    const j = await r.json();
    if (!j.success) throw new Error(`Login falhou: ${j.message}`);
    return j.data.token;
}

async function fetchPhotos(token) {
    const headers = { Authorization: `Bearer ${token}` };
    const page = async p => {
        const r = await fetch(`${API_URL}/photos/event/${EVENT_ID}?limit=100&page=${p}`, { headers, timeout: 60000 });
        const j = await r.json();
        if (!j.success) throw new Error(`Listagem falhou (pagina ${p}): ${j.message}`);
        return j.data;
    };
    const first = await page(1);
    const map = new Map(first.photos.map(x => [x.id, x]));
    for (let p = 2; p <= first.pagination.totalPages; p += 8) {
        const batch = [];
        for (let i = p; i < Math.min(p + 8, first.pagination.totalPages + 1); i++) batch.push(page(i));
        (await Promise.all(batch)).forEach(d => d.photos.forEach(x => map.set(x.id, x)));
    }
    return [...map.values()];
}

async function listS3(bucket, prefix) {
    let out = [], token;
    do {
        const r = await s3.send(new ListObjectsV2Command({ Bucket: bucket, Prefix: prefix, ContinuationToken: token }));
        out = out.concat((r.Contents || []).map(o => ({ key: o.Key, time: o.LastModified, etag: o.ETag })));
        token = r.NextContinuationToken;
    } while (token);
    return out;
}

const watermarkKeyOf = originalKey => originalKey.replace('/originals/', '/watermarked/').replace(/\.[^.]+$/, '.jpg');

async function buildPlan(photos) {
    const [originals, watermarks] = await Promise.all([
        listS3(BUCKET_ORIG, `events/${EVENT_ID}/originals/`),
        listS3(BUCKET_WM, `events/${EVENT_ID}/watermarked/`)
    ]);
    const wmSet = new Set(watermarks.map(w => w.key));
    const dbKeys = new Set(photos.map(p => p.originalKey));

    const stuck = photos.filter(p => ['pending', 'failed'].includes(p.processingStatus));
    const hasWm = p => wmSet.has(watermarkKeyOf(p.originalKey));
    const groupA = stuck.filter(p => hasWm(p)
        && (p.processingStatus === 'failed' || ageMin(p.createdAt) >= MIN_AGE_MIN));
    const groupB = stuck.filter(p => !hasWm(p) && ageMin(p.createdAt) >= STALE_MIN);
    const queue = stuck.filter(p => p.processingStatus === 'pending' && !hasWm(p) && ageMin(p.createdAt) < STALE_MIN);
    const recentWithWm = stuck.filter(p => !groupA.includes(p) && !groupB.includes(p) && !queue.includes(p));

    // Orfaos: original sem registro e sem uma copia identica (mesmo ETag) ja registrada
    const byEtag = {};
    originals.forEach(o => { (byEtag[o.etag] = byEtag[o.etag] || []).push(o); });
    const orphans = originals.filter(o => !dbKeys.has(o.key) && ageMin(o.time) > 5);
    const groupC = orphans.filter(o => !byEtag[o.etag].some(x => x.key !== o.key && dbKeys.has(x.key)));
    const dupes = orphans.length - groupC.length;

    return { groupA, groupB, queue, recentWithWm, groupC, dupes };
}

async function runGroupA(targets, state) {
    const fresh = targets.filter(p => {
        const t = state.copied[p.originalKey];
        return !t || ageMin(t) > RETRIGGER_GUARD_MIN;
    });
    log(`\n[A] Reprocessando ${fresh.length} foto(s) (${targets.length - fresh.length} ignorada(s): acionadas ha < ${RETRIGGER_GUARD_MIN} min)`);
    let ok = 0, fail = 0;
    for (let i = 0; i < fresh.length; i += BATCH) {
        const batch = fresh.slice(i, i + BATCH);
        await Promise.all(batch.map(async p => {
            try {
                const head = await s3.send(new HeadObjectCommand({ Bucket: BUCKET_ORIG, Key: p.originalKey }));
                await s3.send(new CopyObjectCommand({
                    Bucket: BUCKET_ORIG,
                    Key: p.originalKey,
                    CopySource: `${BUCKET_ORIG}/${p.originalKey.split('/').map(encodeURIComponent).join('/')}`,
                    MetadataDirective: 'REPLACE',
                    Metadata: { ...head.Metadata, reprocessedat: new Date().toISOString() },
                    ContentType: head.ContentType,
                    ServerSideEncryption: 'AES256'
                }));
                state.copied[p.originalKey] = new Date().toISOString();
                ok++;
            } catch (e) {
                fail++;
                log(`  ERRO ${p.id} ${p.originalKey}: ${e.name}: ${e.message}`);
            }
        }));
        saveState(state);
        log(`  lote ${Math.floor(i / BATCH) + 1}: acionadas ${ok}, erros ${fail} (${Math.min(i + BATCH, fresh.length)}/${fresh.length})`);
        if (i + BATCH < fresh.length) await sleep(PAUSE_S * 1000);
    }
}

async function runGroupC(targets, token, state) {
    log(`\n[C] Reenviando ${targets.length} original(is) sem registro`);
    for (const o of targets) {
        if (state.reuploaded[o.key]) { log(`  ja reenviada: ${o.key}`); continue; }
        try {
            const head = await s3.send(new HeadObjectCommand({ Bucket: BUCKET_ORIG, Key: o.key }));
            const obj = await s3.send(new GetObjectCommand({ Bucket: BUCKET_ORIG, Key: o.key }));
            const buffer = Buffer.from(await obj.Body.transformToByteArray());
            const filename = head.Metadata.originalfilename || path.basename(o.key);
            const form = new FormData();
            form.append('eventId', EVENT_ID);
            form.append('photos', buffer, { filename, contentType: head.ContentType });
            const r = await fetch(`${API_URL}/photos/upload`, {
                method: 'POST',
                headers: { Authorization: `Bearer ${token}`, ...form.getHeaders() },
                body: form,
                timeout: 120000
            });
            const j = await r.json();
            if (r.status !== 201 || !j.data || !j.data.uploaded || j.data.uploaded.length !== 1) {
                throw new Error(`HTTP ${r.status} ${JSON.stringify(j).slice(0, 200)}`);
            }
            state.reuploaded[o.key] = { photoId: j.data.uploaded[0].id, at: new Date().toISOString() };
            saveState(state);
            log(`  OK ${o.key.split('/').pop()} -> foto ${j.data.uploaded[0].id}`);
        } catch (e) {
            log(`  ERRO ${o.key}: ${e.message}`);
        }
        await sleep(1000);
    }
    log('  Os originais orfaos antigos permanecem no S3 (nao foram apagados).');
}

async function verify(photos) {
    const state = loadState();
    const keys = new Set(Object.keys(state.copied));
    const ids = new Set(Object.values(state.reuploaded).map(x => x.photoId));
    const count = list => list.reduce((m, p) => { m[p.processingStatus] = (m[p.processingStatus] || 0) + 1; return m; }, {});
    log('A (reprocessadas por copia):', keys.size, count(photos.filter(p => keys.has(p.originalKey))));
    log('C (reenviadas pela API):    ', ids.size, count(photos.filter(p => ids.has(p.id))));
    const all = count(photos);
    log('Evento inteiro:', photos.length, all);
}

(async () => {
    if (!EVENT_ID) throw new Error('Informe o eventId. Ex.: node reprocess-event.js <eventId> [--execute]');
    if (!BUCKET_ORIG || !BUCKET_WM) throw new Error('S3_BUCKET_ORIGINAL/S3_BUCKET_WATERMARKED nao definidos (snapliApi/.env)');

    const token = await login();
    log(`Evento ${EVENT_ID} - lendo fotos da API...`);
    const photos = await fetchPhotos(token);

    if (VERIFY) return verify(photos);

    const plan = await buildPlan(photos);
    const counts = photos.reduce((m, p) => { m[p.processingStatus] = (m[p.processingStatus] || 0) + 1; return m; }, {});
    log(`\nFotos no banco: ${photos.length}`, counts);
    log(`[A] callback perdido (reprocessar): ${plan.groupA.length}`
        + ` (failed: ${plan.groupA.filter(p => p.processingStatus === 'failed').length})`);
    log(`    aguardando (criadas ha < ${MIN_AGE_MIN} min, ainda com marca d'agua): ${plan.recentWithWm.length}`);
    log(`[B] fila abandonada, sem marca d'agua ha > ${STALE_MIN} min (reprocessar): ${plan.groupB.length}`);
    log(`    fila recente da Lambda (NAO sera tocada): ${plan.queue.length}`);
    log(`[C] originais sem registro (reenviar): ${plan.groupC.length}  | duplicatas inofensivas ignoradas: ${plan.dupes}`);
    plan.groupC.forEach(o => log(`      ${o.key}`));

    if (!EXECUTE) {
        log('\nModo plano: nada foi alterado. Use --execute para aplicar.');
        return;
    }
    if (plan.queue.length > MAX_QUEUE && !FORCE) {
        log(`\nABORTADO: a fila recente da Lambda ainda tem ${plan.queue.length} fotos (limite ${MAX_QUEUE}). Espere esvaziar ou use --force.`);
        process.exitCode = 1;
        return;
    }

    const state = loadState();
    if (ONLY.includes('A')) await runGroupA(plan.groupA, state);
    if (ONLY.includes('B')) await runGroupA(plan.groupB, state);
    if (ONLY.includes('C')) await runGroupC(plan.groupC, token, state);
    log('\nConcluido. Aguarde a Lambda processar e rode com --verify para conferir.');
})().catch(e => { console.error('ERRO:', e.message); process.exit(1); });
