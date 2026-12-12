'use strict';

jest.mock('../../src/models', () => ({
    Event: { create: jest.fn(), findByPk: jest.fn(), findAndCountAll: jest.fn(), findAll: jest.fn() },
    EventPhotographer: { findAll: jest.fn(), findOne: jest.fn(), create: jest.fn() },
    User: { findByPk: jest.fn(), findAll: jest.fn() },
    Photo: { findByPk: jest.fn(), findAll: jest.fn(), count: jest.fn(), sum: jest.fn(), create: jest.fn(), update: jest.fn() },
    WithdrawalRequest: { create: jest.fn(), findAll: jest.fn(), findByPk: jest.fn() },
    MediaFace: {}, OrderItem: { count: jest.fn() },
    sequelize: { transaction: jest.fn(), query: jest.fn(), escape: value => `'${value}'` }
}));
jest.mock('../../src/config/jwt', () => ({ secret: 'event-approval-tests-only', issuer: 'tests', audience: 'tests' }));
jest.mock('../../src/config/aws', () => ({ rekognition: { collectionId: 'tests' } }));
jest.mock('../../src/services/s3.service', () => ({ uploadOriginal: jest.fn(), generatePresignedUrl: jest.fn() }));
jest.mock('../../src/services/image.service', () => ({ getMetadata: jest.fn() }));
jest.mock('../../src/services/rekognition.service', () => ({ searchFacesByImage: jest.fn() }));
jest.mock('../../src/services/video-upload.service', () => ({ start: jest.fn(), part: jest.fn(), finish: jest.fn(), cancel: jest.fn() }));
jest.mock('../../src/services/media-preview.service', () => ({ previewUrls: jest.fn() }));
jest.mock('../../src/services/email.service', () => ({ sendWithdrawalRequestEmail: jest.fn() }));
jest.mock('../../src/utils/logger', () => ({ info: jest.fn(), error: jest.fn() }));

const express = require('express');
const request = require('supertest');
const jwt = require('jsonwebtoken');
const { Op, literal } = require('sequelize');
const config = require('../../src/config/jwt');
const { Event, EventPhotographer, OrderItem, User, Photo, WithdrawalRequest, sequelize } = require('../../src/models');
const storage = require('../../src/services/s3.service');
const uploads = require('../../src/services/video-upload.service');
const rekognition = require('../../src/services/rekognition.service');
const emailService = require('../../src/services/email.service');
const logger = require('../../src/utils/logger');
const { errorHandler } = require('../../src/middleware/errorHandler');
const app = express();
app.use(express.json());
app.use('/events', require('../../src/routes/event.routes'));
app.use('/withdrawals', require('../../src/routes/withdrawal.routes'));
app.use('/photos', require('../../src/routes/photo.routes'));
app.use('/videos', require('../../src/routes/video.routes'));
app.use('/search', require('../../src/routes/search.routes'));
app.use('/users', require('../../src/routes/user.routes'));
app.use(errorHandler);

const photographerId = '11111111-1111-4111-8111-111111111111';
const organizerId = '22222222-2222-4222-8222-222222222222';
const adminId = '33333333-3333-4333-8333-333333333333';
const eventId = '44444444-4444-4444-8444-444444444444';
const otherId = '55555555-5555-4555-8555-555555555555';
const mediaId = '66666666-6666-4666-8666-666666666666';
const transaction = { LOCK: { UPDATE: 'UPDATE' } };
let event;
let users;
let withdrawals;
let links;

const percentage = (id, value = 50) => ({ photographerId: id, commissionType: 'percentage', commissionPercentage: value });
const fixed = (id, value = 100) => ({ photographerId: id, commissionType: 'fixed', fixedAmount: value });

function auth(role = 'fotografo', id) {
    const userId = id || { admin: adminId, fotografo: photographerId, organizador: organizerId }[role];
    return jwt.sign({ userId }, config.secret, { issuer: config.issuer, audience: config.audience });
}

function send(method, path, body, role = 'fotografo', id) {
    return request(app)[method](path).auth(auth(role, id), { type: 'bearer' }).send(body);
}

beforeEach(() => {
    jest.resetAllMocks();
    users = {
        [adminId]: { id: adminId, role: 'admin', isActive: true },
        [photographerId]: { id: photographerId, role: 'fotografo', isActive: true, pixKey: 'photo-pix' },
        [organizerId]: { id: organizerId, role: 'organizador', isActive: true, pixKey: 'organizer-pix' },
        [otherId]: { id: otherId, role: 'fotografo', isActive: true, pixKey: 'other-pix' }
    };
    event = {
        id: eventId, name: 'Evento', date: '2026-11-20', createdBy: photographerId,
        approvalStatus: 'pending', isActive: false, archivedAt: null,
        organizerId, organizerCommissionPercentage: 15,
        update: jest.fn(async function (values) { Object.assign(this, values); return this; }),
        setDataValue(key, value) { this[key] = value; }
    };
    withdrawals = [];
    links = [{ eventId, commissionType: 'percentage', commissionPercentage: 50, fixedAmount: null, photographerId }];
    const linkRow = values => ({
        fixedAmount: null, commissionPercentage: null, ...values,
        update: async function (changes) { Object.assign(this, changes); return this; },
        destroy: async function () { links.splice(links.indexOf(this), 1); }
    });
    links = links.map(linkRow);
    const matches = where => row => Object.entries(where).every(([key, value]) => (
        key === 'eventId' && value?.[Op.in] ? value[Op.in].includes(row.eventId) : row[key] === value
    ));
    EventPhotographer.findAll.mockImplementation(async ({ where }) => links.filter(matches(where)));
    EventPhotographer.findOne.mockImplementation(async ({ where }) => links.find(matches(where)) || null);
    EventPhotographer.create.mockImplementation(async values => { const row = linkRow(values); links.push(row); return row; });
    Event.findAll.mockResolvedValue([]);
    let tail = Promise.resolve();
    sequelize.transaction.mockImplementation(callback => {
        const result = tail.then(() => callback(transaction));
        tail = result.catch(() => {});
        return result;
    });
    User.findByPk.mockImplementation(async id => users[id]);
    User.findAll.mockResolvedValue([]);
    Event.findByPk.mockImplementation(async () => event);
    Event.create.mockImplementation(async values => ({ id: eventId, ...values }));
    Event.findAndCountAll.mockResolvedValue({ count: 0, rows: [] });
    Photo.findByPk.mockImplementation(async () => ({ id: mediaId, eventId, mediaType: 'video', event }));
    Photo.findAll.mockResolvedValue([]);
    Photo.count.mockResolvedValue(0);
    WithdrawalRequest.create.mockImplementation(async data => {
        const stored = {
            id: `withdrawal-${withdrawals.length}`, ...data,
            update: async function (values) { Object.assign(this, values); return this; }
        };
        withdrawals.push(stored);
        return stored;
    });
    WithdrawalRequest.findByPk.mockImplementation(async id => withdrawals.find(row => row.id === id));
    WithdrawalRequest.findAll.mockImplementation(async ({ where }) => withdrawals.filter(row => (
        Object.entries(where).every(([key, value]) => row[key] === value)
    )));
    sequelize.query.mockImplementation(async (sql, options) => {
        expect(options.transaction === undefined || options.transaction === transaction).toBe(true);
        const { userId, photographerId: removed } = options.replacements || {};
        const forPhotographer = sql.includes('"photographerId" = :');
        const field = forPhotographer ? 'photographerId' : 'organizerId';
        const reserved = withdrawals.filter(row => (
            (forPhotographer ? row[field] === (userId || removed) : row[field])
            && ['pending', 'approved', 'paid'].includes(row.status)
        ));
        if (sql.includes('AS "count"')) return [{ count: reserved.filter(row => row.status !== 'paid').length }];
        if (sql.includes('AS "reservedOrPaidTotal"')) return [{ reservedOrPaidTotal: reserved.reduce((sum, row) => sum + row.amount, 0) }];
        if (sql.includes('AS "totalOrders"')) return [{ totalOrders: 1, totalRevenue: 100, totalPhotosSold: 3 }];
        return [];
    });
});

test('photographer creation fixes the beneficiary and approval state on the server', async () => {
    const response = await send('post', '/events', {
        name: 'Evento', date: '2026-11-20', organizerId, organizerCommissionPercentage: 15,
        photographers: [percentage(otherId), percentage(adminId, 10)],
        isActive: true, approvalStatus: 'approved', approvedBy: adminId
    });
    expect(response.status).toBe(201);
    expect(Event.create).toHaveBeenCalledWith(expect.objectContaining({
        createdBy: photographerId, approvalStatus: 'pending',
        isActive: false, approvedBy: null, approvedAt: null
    }), expect.anything());
    expect(links.map(link => [link.photographerId, link.commissionPercentage])).toEqual([[photographerId, 50]]);
});

test('admin can create an immediately approved event without either beneficiary', async () => {
    links.length = 0;
    const response = await send('post', '/events', { name: 'Evento', date: '2026-11-20' }, 'admin');
    expect(response.status).toBe(201);
    expect(response.body.data.event).toMatchObject({
        approvalStatus: 'approved', isActive: true, organizerId: null, approvedBy: adminId
    });
    expect(links).toEqual([]);
});

test('admin creates an event with several photographers mixing percentage and fixed amounts', async () => {
    links.length = 0;
    const response = await send('post', '/events', {
        name: 'Evento', date: '2026-11-20', organizerId, organizerCommissionPercentage: 100,
        photographers: [percentage(photographerId, 0), fixed(otherId, '250.50')]
    }, 'admin');
    expect(response.status).toBe(201);
    expect(links.map(link => [link.photographerId, link.commissionType, link.commissionPercentage, link.fixedAmount])).toEqual([
        [photographerId, 'percentage', 0, null], [otherId, 'fixed', null, '250.50']
    ]);
});

test.each([
    ['above 100 combined', [percentage(photographerId, 85.01)]],
    ['too many decimals', [percentage(photographerId, 1.001)]],
    ['missing percentage', [{ ...percentage(photographerId), commissionPercentage: null }]],
    ['negative percentage', [percentage(photographerId, -1)]],
    ['zero fixed amount', [fixed(photographerId, 0)]],
    ['negative fixed amount', [fixed(photographerId, -5)]],
    ['fixed with too many decimals', [fixed(photographerId, 10.001)]],
    ['missing fixed amount', [{ ...fixed(photographerId), fixedAmount: null }]],
    ['unknown type', [{ ...percentage(photographerId), commissionType: 'bonus' }]],
    ['repeated photographer', [percentage(photographerId, 1), fixed(photographerId, 10)]],
    ['percentages of several photographers above 100', [percentage(photographerId, 50), percentage(otherId, 40)]]
])('rejects invalid commissions before creating an event: %s', async (name, photographers) => {
    const response = await send('post', '/events', {
        name: 'Evento', date: '2026-11-20', organizerId, organizerCommissionPercentage: 15, photographers
    }, 'admin');
    expect(response.status).toBe(400);
    expect(Event.create).not.toHaveBeenCalled();
});

test('accepts fractional commissions whose sum is exactly 100%', async () => {
    const response = await send('post', '/events', {
        name: 'Evento', date: '2026-11-20', organizerId, organizerCommissionPercentage: 15.15,
        photographers: [percentage(photographerId, 84.85)]
    });
    expect(response.status).toBe(201);
});

test('fixed amounts do not count against the 100% commission limit', async () => {
    const response = await send('post', '/events', {
        name: 'Evento', date: '2026-11-20', organizerId, organizerCommissionPercentage: 15,
        photographers: [percentage(photographerId, 85), fixed(otherId, 5000)]
    }, 'admin');
    expect(response.status).toBe(201);
});

test('inactive or wrong-role beneficiaries are refused', async () => {
    users[organizerId].isActive = false;
    expect((await send('post', '/events', {
        name: 'Evento', date: '2026-11-20', organizerId, organizerCommissionPercentage: 15, photographers: [percentage(photographerId)]
    })).status).toBe(400);
    users[organizerId].isActive = true;
    users[organizerId].role = 'fotografo';
    expect((await send('patch', `/events/${eventId}/approve`, {}, 'admin')).status).toBe(400);
    users[organizerId].role = 'organizador';
    users[otherId].role = 'organizador';
    expect((await send('patch', `/events/${eventId}/approve`, { photographers: [percentage(otherId)] }, 'admin')).status).toBe(400);
    users[otherId].isActive = false;
    users[otherId].role = 'fotografo';
    expect((await send('patch', `/events/${eventId}/approve`, { photographers: [percentage(otherId)] }, 'admin')).status).toBe(400);
});

test.each(['fotografo', 'organizador'])('only admin can approve; %s cannot', async role => {
    expect((await send('patch', `/events/${eventId}/approve`, {}, role)).status).toBe(403);
    expect(event.update).not.toHaveBeenCalled();
});

test('admin validates and saves the final commissions in the approval transaction', async () => {
    const response = await send('patch', `/events/${eventId}/approve`, { name: 'Validado', photographers: [percentage(photographerId, 60), fixed(otherId, 80)] }, 'admin');
    expect(response.status).toBe(200);
    expect(event).toMatchObject({ name: 'Validado', approvalStatus: 'approved', isActive: true, approvedBy: adminId });
    expect(links.map(link => [link.photographerId, link.commissionType, link.commissionPercentage, link.fixedAmount])).toEqual([
        [photographerId, 'percentage', 60, null], [otherId, 'fixed', null, 80]
    ]);
    expect(event.approvedAt).toBeInstanceOf(Date);
    expect(Event.findByPk).toHaveBeenCalledWith(eventId, { transaction, lock: 'UPDATE' });
    expect(event.update.mock.calls[0][1].transaction).toBe(transaction);
    expect((await send('patch', `/events/${eventId}/approve`, { name: 'Sobrescrito' }, 'admin')).status).toBe(409);
    expect(event.name).toBe('Validado');
});

test('two approval requests cannot replace the first approved configuration', async () => {
    const results = await Promise.all([
        send('patch', `/events/${eventId}/approve`, { photographers: [percentage(photographerId, 60)] }, 'admin'),
        send('patch', `/events/${eventId}/approve`, { photographers: [percentage(photographerId, 70)] }, 'admin')
    ]);
    expect(results.map(result => result.status).sort()).toEqual([200, 409]);
    expect(event.update).toHaveBeenCalledTimes(1);
});

test.each([
    ['put', { name: 'Alterado' }, 'fotografo', 409],
    ['delete', {}, 'fotografo', 409],
    ['put', { isActive: true }, 'admin', 409],
    ['put', { approvalStatus: 'approved' }, 'admin', 400]
])('pending event rejects %s %j for %s', async (method, body, role, status) => {
    expect((await send(method, `/events/${eventId}`, body, role)).status).toBe(status);
    expect(event.update).not.toHaveBeenCalled();
});

test('approved financial fields remain admin-only and partial edits validate the final sum', async () => {
    event.approvalStatus = 'approved';
    expect((await send('put', `/events/${eventId}`, { photographers: [percentage(photographerId, 60)] })).status).toBe(403);
    expect((await send('put', `/events/${eventId}`, { organizerCommissionPercentage: 51 }, 'admin')).status).toBe(400);
    expect(event.update).not.toHaveBeenCalled();
    expect((await send('put', `/events/${eventId}`, { photographers: [percentage(photographerId, 0)] }, 'admin')).status).toBe(200);
    expect((await send('put', `/events/${eventId}`, { photographers: [fixed(photographerId, 300), percentage(otherId, 40)] }, 'admin')).status).toBe(200);
    expect(links.map(link => [link.photographerId, link.commissionType])).toEqual([[photographerId, 'fixed'], [otherId, 'percentage']]);
    expect((await send('put', `/events/${eventId}`, { name: 'Sem mexer nos fotógrafos' }, 'admin')).status).toBe(200);
    expect(links).toHaveLength(2);
});

test('a photographer with requested withdrawals cannot be removed from the event', async () => {
    event.approvalStatus = 'approved';
    expect((await send('post', '/withdrawals', { eventId, amount: 10 })).status).toBe(201);
    expect((await send('put', `/events/${eventId}`, { photographers: [percentage(otherId)] }, 'admin')).status).toBe(409);
    expect(links.map(link => link.photographerId)).toEqual([photographerId]);
    withdrawals[0].status = 'rejected';
    expect((await send('put', `/events/${eventId}`, { photographers: [percentage(otherId)] }, 'admin')).status).toBe(200);
    expect(links.map(link => link.photographerId)).toEqual([otherId]);
});

test('assigned photographer can access and edit an approved event created by admin', async () => {
    event.createdBy = adminId;
    event.approvalStatus = 'approved';
    expect((await send('get', `/events/${eventId}`)).status).toBe(200);
    expect((await send('put', `/events/${eventId}`, { name: 'Renomeado' })).status).toBe(200);
    expect((await send('get', `/events/${eventId}`, undefined, 'fotografo', otherId)).status).toBe(403);
    links.push({ eventId, photographerId: otherId, commissionType: 'fixed', fixedAmount: 10 });
    expect((await send('get', `/events/${eventId}`, undefined, 'fotografo', otherId)).status).toBe(200);
});

test('photographer listing combines ownership and assignment without replacing search criteria', async () => {
    expect((await request(app).get('/events?search=Festival').auth(auth(), { type: 'bearer' })).status).toBe(200);
    const { where } = Event.findAndCountAll.mock.calls[0][0];
    expect(where[Op.and]).toEqual([{
        [Op.or]: [
            { createdBy: photographerId },
            { id: { [Op.in]: literal(`(SELECT "eventId" FROM event_photographers WHERE "photographerId" = '${photographerId}')`) } }
        ]
    }]);
    expect(where[Op.or]).toHaveLength(3);
});

test('only admin searches photographers; the lookup remains bounded to active photographers', async () => {
    expect((await send('get', '/users/search-photographers?q=ab')).status).toBe(403);
    expect((await send('get', '/users/search-photographers?q=ab', undefined, 'admin')).status).toBe(200);
    expect(User.findAll).toHaveBeenCalledWith(expect.objectContaining({
        where: expect.objectContaining({ role: 'fotografo', isActive: true }), limit: 8
    }));
});

test('pending photo upload by event ID is refused before any storage write', async () => {
    const response = await request(app).post('/photos/upload').auth(auth(), { type: 'bearer' })
        .field('eventId', eventId).attach('photos', Buffer.from('image'), { filename: 'photo.jpg', contentType: 'image/jpeg' });
    expect(response.status).toBe(409);
    expect(storage.uploadOriginal).not.toHaveBeenCalled();
    expect(Photo.create).not.toHaveBeenCalled();
});

test.each([
    ['get', `/photos/event/${eventId}`, {}],
    ['get', `/photos/event/${eventId}/gallery`, {}],
    ['get', `/photos/${mediaId}`, {}],
    ['get', `/photos/${mediaId}/download`, {}],
    ['post', `/photos/${mediaId}/retry`, {}],
    ['delete', `/photos/${mediaId}`, {}],
    ['post', '/videos/uploads', { eventId }],
    ['put', `/videos/uploads/${mediaId}/parts/1`, {}],
    ['post', `/videos/uploads/${mediaId}/complete`, { parts: [] }],
    ['delete', `/videos/uploads/${mediaId}`, {}],
    ['get', `/videos/${mediaId}/status`, {}],
    ['get', `/search/event/${eventId}`, {}]
])('pending event blocks %s %s, including admin operational use', async (method, path, body) => {
    expect((await send(method, path, body)).status).toBe(409);
    expect((await send(method, path, body, 'admin')).status).toBe(409);
    expect(storage.generatePresignedUrl).not.toHaveBeenCalled();
    expect(uploads.start).not.toHaveBeenCalled();
    expect(uploads.part).not.toHaveBeenCalled();
    expect(uploads.finish).not.toHaveBeenCalled();
});

test('facial lookup requires approved, active and nonarchived events in the database query', async () => {
    rekognition.searchFacesByImage.mockResolvedValue({ matchCount: 1, matches: [{ externalImageId: mediaId }] });
    const result = await request(app).post('/search/face')
        .attach('searchPhoto', Buffer.from('reference'), { filename: 'face.jpg', contentType: 'image/jpeg' });
    expect(result.status).toBe(200);
    expect(Photo.findAll.mock.calls[0][0].include[0].where).toEqual({ approvalStatus: 'approved', isActive: true, archivedAt: null });
});

test('authorship alone does not grant withdrawal rights', async () => {
    event.approvalStatus = 'approved';
    links[0].photographerId = otherId;
    expect((await send('get', `/withdrawals/balance/${eventId}`)).status).toBe(403);
    expect((await send('post', '/withdrawals', { eventId, amount: 10 })).status).toBe(403);
});

test('pending approval and missing PIX prevent withdrawals', async () => {
    expect((await send('post', '/withdrawals', { eventId, amount: 10 })).status).toBe(409);
    event.approvalStatus = 'approved';
    users[photographerId].pixKey = null;
    expect((await send('post', '/withdrawals', { eventId, amount: 10 })).status).toBe(400);
    expect(WithdrawalRequest.create).not.toHaveBeenCalled();
    expect(emailService.sendWithdrawalRequestEmail).not.toHaveBeenCalled();
});

test('both beneficiaries can reserve independently and cannot choose the other commission', async () => {
    event.approvalStatus = 'approved';
    expect((await send('post', '/withdrawals', { eventId, amount: 10 }, 'organizador')).status).toBe(201);
    expect((await send('post', '/withdrawals', { eventId, amount: 40, organizerId, photographerId: otherId })).status).toBe(201);
    expect(withdrawals).toEqual([
        expect.objectContaining({ organizerId, photographerId: null, pixKey: 'organizer-pix' }),
        expect.objectContaining({ organizerId: null, photographerId, pixKey: 'photo-pix' })
    ]);
    const photoBalance = await send('get', `/withdrawals/balance/${eventId}?commissionType=organizer`);
    const organizerBalance = await send('get', `/withdrawals/balance/${eventId}?commissionType=photographer`, undefined, 'organizador');
    expect(photoBalance.body.data).toMatchObject({ commissionType: 'photographer', balance: { commissionTotal: 50, availableBalance: 10 } });
    expect(organizerBalance.body.data).toMatchObject({ commissionType: 'organizer', balance: { commissionTotal: 15, availableBalance: 5 } });
    expect(Event.findByPk).toHaveBeenCalledWith(eventId, { transaction, lock: 'UPDATE' });
    expect(emailService.sendWithdrawalRequestEmail).toHaveBeenNthCalledWith(1, withdrawals[0], event, users[organizerId]);
    expect(emailService.sendWithdrawalRequestEmail).toHaveBeenNthCalledWith(2, withdrawals[1], event, users[photographerId]);
});

test('withdrawal email is sent after the transaction commits', async () => {
    event.approvalStatus = 'approved';
    let committed = false;
    sequelize.transaction.mockImplementation(async callback => {
        const result = await callback(transaction);
        expect(emailService.sendWithdrawalRequestEmail).not.toHaveBeenCalled();
        committed = true;
        return result;
    });
    emailService.sendWithdrawalRequestEmail.mockImplementation(async () => {
        expect(committed).toBe(true);
    });
    expect((await send('post', '/withdrawals', { eventId, amount: 10 })).status).toBe(201);
    expect(emailService.sendWithdrawalRequestEmail).toHaveBeenCalledTimes(1);
});

test('failed withdrawal persistence does not send an email', async () => {
    event.approvalStatus = 'approved';
    sequelize.transaction.mockRejectedValue(new Error('Commit failed'));
    expect((await send('post', '/withdrawals', { eventId, amount: 10 })).status).toBe(500);
    expect(emailService.sendWithdrawalRequestEmail).not.toHaveBeenCalled();
});

test('email failure is logged without failing or duplicating the saved withdrawal', async () => {
    event.approvalStatus = 'approved';
    emailService.sendWithdrawalRequestEmail.mockRejectedValue(new Error('Provider unavailable'));
    const response = await send('post', '/withdrawals', { eventId, amount: 10 });
    expect(response.status).toBe(201);
    expect(withdrawals).toHaveLength(1);
    expect(logger.error).toHaveBeenCalledWith('Falha ao enviar email de resgate (solicitação já criada)', {
        withdrawalRequestId: withdrawals[0].id, error: 'Provider unavailable'
    });
});

test('duplicate concurrent withdrawals reserve only once; rejecting frees that commission', async () => {
    event.approvalStatus = 'approved';
    const results = await Promise.all([
        send('post', '/withdrawals', { eventId, amount: 40 }),
        send('post', '/withdrawals', { eventId, amount: 40 })
    ]);
    expect(results.map(result => result.status).sort()).toEqual([201, 400]);
    expect(withdrawals).toHaveLength(1);
    expect(emailService.sendWithdrawalRequestEmail).toHaveBeenCalledTimes(1);
    expect((await send('patch', '/withdrawals/withdrawal-0/status', { status: 'rejected' }, 'admin')).status).toBe(200);
    expect((await send('post', '/withdrawals', { eventId, amount: 50 })).status).toBe(201);
});

test('each photographer has their own balance and withdrawal history on a shared event', async () => {
    event.approvalStatus = 'approved';
    links.push({ eventId, photographerId: otherId, commissionType: 'percentage', commissionPercentage: 20, fixedAmount: null });
    await send('post', '/withdrawals', { eventId, amount: 40 });
    withdrawals[0].status = 'paid';
    expect((await send('get', `/withdrawals/balance/${eventId}`)).body.data.balance.availableBalance).toBe(10);
    expect((await send('get', `/withdrawals/balance/${eventId}`, undefined, 'fotografo', otherId)).body.data.balance)
        .toMatchObject({ commissionTotal: 20, reservedOrPaidTotal: 0, availableBalance: 20 });
    expect((await send('post', '/withdrawals', { eventId, amount: 20 }, 'fotografo', otherId)).status).toBe(201);
    expect((await send('get', '/withdrawals')).body.data.withdrawalRequests).toHaveLength(1);
    expect((await send('get', '/withdrawals', undefined, 'fotografo', otherId)).body.data.withdrawalRequests).toHaveLength(1);
    expect(withdrawals[0]).toMatchObject({ photographerId, amount: 40, pixKey: 'photo-pix' });
});

test('admin must say which photographer when reading a balance of an event with several', async () => {
    event.approvalStatus = 'approved';
    expect((await send('get', `/withdrawals/balance/${eventId}?commissionType=photographer`, undefined, 'admin')).status).toBe(200);
    links.push({ eventId, photographerId: otherId, commissionType: 'fixed', fixedAmount: 70 });
    expect((await send('get', `/withdrawals/balance/${eventId}?commissionType=photographer`, undefined, 'admin')).status).toBe(400);
    const fixedBalance = await send('get', `/withdrawals/balance/${eventId}?commissionType=photographer&photographerId=${otherId}`, undefined, 'admin');
    expect(fixedBalance.body.data.balance).toEqual({ commissionType: 'fixed', commissionTotal: 70, reservedOrPaidTotal: 0, availableBalance: 70 });
});

describe('photographers paid a fixed amount', () => {
    beforeEach(() => {
        event.approvalStatus = 'approved';
        links[0] = { ...links[0], commissionType: 'fixed', commissionPercentage: null, fixedAmount: 100 };
    });

    test('see no sales on the event list and on their own balance, but can withdraw the fixed amount', async () => {
        Event.findAndCountAll.mockResolvedValue({ count: 1, rows: [event] });
        const listing = JSON.stringify((await send('get', '/events')).body);
        for (const key of ['totalRevenue', 'paidOrdersCount', 'requestedAmount', 'organizerBalance']) expect(listing).not.toContain(key);
        expect(sequelize.query.mock.calls.some(([sql]) => sql.includes('order_items'))).toBe(false);
        const balance = (await send('get', `/withdrawals/balance/${eventId}`)).body.data.balance;
        expect(balance).toEqual({ commissionType: 'fixed', commissionTotal: 100, reservedOrPaidTotal: 0, availableBalance: 100 });
        expect((await send('post', '/withdrawals', { eventId, amount: 100 })).status).toBe(201);
        expect((await send('post', '/withdrawals', { eventId, amount: 0.01 })).status).toBe(400);
    });

    test('are left out of the sales and revenue shown on their dashboard', async () => {
        Event.findAll.mockResolvedValue([{ id: 'fixed-event' }, { id: 'percentage-event' }]);
        links.push({ eventId: 'fixed-event', photographerId, commissionType: 'fixed', fixedAmount: 10 });
        links[0].eventId = 'fixed-event';
        sequelize.query.mockResolvedValue([{ photos_sold: 3, revenue: '30', period: '2026-11', ordersCount: 1 }]);
        expect((await send('get', '/search/statistics')).status).toBe(200);
        expect((await send('get', '/search/sales-statistics')).status).toBe(200);
        const salesQueries = sequelize.query.mock.calls.filter(([sql]) => sql.includes('order_items'));
        expect(salesQueries).toHaveLength(2);
        for (const [, options] of salesQueries) expect(options.replacements.eventIds).toEqual(['percentage-event']);
        links.length = 0;
        links.push({ eventId: 'fixed-event', photographerId, commissionType: 'fixed', fixedAmount: 10 });
        Event.findAll.mockResolvedValue([{ id: 'fixed-event' }]);
        sequelize.query.mockClear();
        const stats = await send('get', '/search/statistics');
        expect(stats.body.data).toMatchObject({ totalPhotosSold: 0, totalRevenue: '0.00' });
        expect((await send('get', '/search/sales-statistics')).body.data.sales).toEqual([]);
        expect(sequelize.query.mock.calls.some(([sql]) => sql.includes('order_items'))).toBe(false);
    });

    test('are not told how many sales a photo has when deleting it', async () => {
        OrderItem.count.mockResolvedValue(2);
        const hidden = await send('delete', `/photos/${mediaId}`);
        expect(hidden.status).toBe(409);
        expect(hidden.body.message).toBe('Esta foto não pode ser excluída');
        links[0] = { ...links[0], commissionType: 'percentage', commissionPercentage: 50 };
        expect((await send('delete', `/photos/${mediaId}`)).body.message).toContain('2 venda(s)');
    });
});

describe('withdrawal notification email', () => {
    let service;
    const withdrawal = { id: 'withdrawal-123', photographerId, amount: '1234.56', pixKey: 'saved-pix', notes: '<b>Urgente & importante</b>' };
    const beneficiary = { name: 'Maria <Silva>', email: 'maria@example.com', pixKey: 'changed-pix' };

    beforeEach(() => {
        const actual = jest.requireActual('../../src/services/email.service');
        service = Object.create(Object.getPrototypeOf(actual));
        service.transporter = { sendMail: jest.fn().mockResolvedValue({ messageId: 'test' }) };
    });

    test('sends payment-style HTML and plain text to the requested admin using the saved PIX', async () => {
        await service.sendWithdrawalRequestEmail(withdrawal, { name: 'Evento <Teste>' }, beneficiary);
        const [mail] = service.transporter.sendMail.mock.calls[0];
        expect(mail.to).toBe('wagnerdesignweb@gmail.com');
        expect(mail.subject).toBe('Solicitação de resgate de comissão - Snapli');
        expect(mail.html).toContain('background-color: #09090B');
        expect(mail.html).toContain('background-color: #1C1C21');
        expect(mail.html).toContain('#C8FF00');
        expect(mail.html).toContain('Fotógrafo');
        expect(mail.html).toContain('Maria &lt;Silva&gt;');
        expect(mail.html).toContain('Evento &lt;Teste&gt;');
        expect(mail.html).toContain('&lt;b&gt;Urgente &amp; importante&lt;/b&gt;');
        expect(mail.html).not.toContain('changed-pix');
        expect(mail.text).toContain('Valor solicitado: R$ 1.234,56');
        expect(mail.text).toContain('Chave PIX: saved-pix');
        expect(mail.text).toContain('Email: maria@example.com');
        expect(mail.html).toContain('/admin/withdrawals');
        expect(mail.text).toContain('/admin/withdrawals');
    });

    test('supports organizers without notes via the existing Resend transport', async () => {
        service.resendClient = { emails: { send: jest.fn().mockResolvedValue({ data: { id: 'test' } }) } };
        await service.sendWithdrawalRequestEmail({ ...withdrawal, photographerId: null, organizerId, notes: null }, event, beneficiary);
        const [mail] = service.resendClient.emails.send.mock.calls[0];
        expect(mail.to).toEqual(['wagnerdesignweb@gmail.com']);
        expect(mail.html).toContain('Organizador');
        expect(mail.html).not.toContain('Observações');
        expect(service.transporter.sendMail).not.toHaveBeenCalled();
    });

    test('propagates provider failures so the controller can log the saved request ID', async () => {
        service.transporter.sendMail.mockRejectedValue(new Error('SMTP failed'));
        await expect(service.sendWithdrawalRequestEmail(withdrawal, event, beneficiary)).rejects.toThrow('SMTP failed');
    });
});
