'use strict';

const { spawnSync } = require('node:child_process');

jest.mock('../../src/models', () => ({
    sequelize: { query: jest.fn(), transaction: jest.fn(), escape: value => `'${value}'` },
    Event: { findAndCountAll: jest.fn(), findByPk: jest.fn() },
    Photo: {},
    User: { findByPk: jest.fn() },
    EventPhotographer: { findAll: jest.fn(), findOne: jest.fn() },
    WithdrawalRequest: { create: jest.fn() }
}));
jest.mock('../../src/utils/logger', () => ({ error: jest.fn(), info: jest.fn() }));

const { sequelize, Event, EventPhotographer, User, WithdrawalRequest } = require('../../src/models');
const commissionService = require('../../src/services/commission.service');
const eventController = require('../../src/controllers/event.controller');
const withdrawalController = require('../../src/controllers/withdrawal.controller');

const fixture = `
    CREATE TABLE orders (id TEXT, "totalAmount" REAL, status TEXT);
    CREATE TABLE photos (id TEXT, "eventId" TEXT, "mediaType" TEXT);
    CREATE TABLE order_items (id TEXT, "orderId" TEXT, "photoId" TEXT, price REAL);
    CREATE TABLE withdrawal_requests ("eventId" TEXT, amount REAL, status TEXT, "organizerId" TEXT DEFAULT 'organizer-a', "photographerId" TEXT);
    INSERT INTO orders VALUES ('mixed', 100, 'paid');
    INSERT INTO photos VALUES
        ('photo-a', 'event-a', 'photo'),
        ('free-photo-a', 'event-a', 'photo'),
        ('video-b', 'event-b', 'video');
    INSERT INTO order_items VALUES
        ('item-a', 'mixed', 'photo-a', 30),
        ('free-item-a', 'mixed', 'free-photo-a', 0),
        ('item-b', 'mixed', 'video-b', 70);
`;

let adjustment;

function executeSql(sql) {
    const result = spawnSync('sqlite3', ['-json', ':memory:', fixture + adjustment + sql], { encoding: 'utf8' });
    if (result.error) throw result.error;
    if (result.status !== 0) throw new Error(result.stderr);
    return result.stdout.trim() ? JSON.parse(result.stdout) : [];
}

beforeEach(() => {
    jest.clearAllMocks();
    adjustment = '';
    sequelize.transaction.mockImplementation(callback => callback({ LOCK: { UPDATE: 'UPDATE' } }));
    sequelize.query.mockImplementation(async (sql, { replacements }) => executeSql(
        sql.replace(/:eventIds/g, (replacements.eventIds || []).map(id => `'${id}'`).join(','))
            .replace(/:eventId/g, `'${replacements.eventId}'`)
            .replace(/:userId/g, `'${replacements.userId}'`)
            .replace(/:statuses/g, (replacements.statuses || []).map(status => `'${status}'`).join(','))
    ));
    Event.findAndCountAll.mockResolvedValue({ count: 0, rows: [] });
    EventPhotographer.findAll.mockResolvedValue([]);
    EventPhotographer.findOne.mockResolvedValue(null);
});

async function listedRevenue(eventId) {
    const next = jest.fn();
    const res = { json: jest.fn(body => JSON.parse(JSON.stringify(body))) };
    const event = { id: eventId };
    event.setDataValue = (key, value) => { event[key] = value; };
    Event.findAndCountAll.mockResolvedValue({ count: 1, rows: [event] });
    await eventController.getAll({ query: {}, userRole: 'admin' }, res, next);
    expect(next).not.toHaveBeenCalled();
    return Number(event.totalRevenue);
}

test.each([
    ['event-a', 30, 2],
    ['event-b', 70, 1]
])('attributes only the items from %s, including free photos and videos', async (eventId, revenue, itemCount) => {
    const summary = await commissionService.getEventSalesSummary(eventId);
    expect(summary).toEqual({
        totalOrders: 1,
        totalRevenue: revenue,
        totalPhotosSold: itemCount,
        avgPhotosPerOrder: itemCount,
        avgOrderValue: revenue
    });
    expect(await listedRevenue(eventId)).toBe(revenue);
    const balance = await commissionService.getOrganizerEventBalance({ id: eventId, organizerCommissionPercentage: 10 });
    expect(balance.commissionTotal).toBeCloseTo(revenue * 0.1);
    expect(balance.availableBalance).toBeCloseTo(revenue * 0.1);
});

test.each([['event-a', 24], ['event-b', 56]])('allocates adjusted order totals proportionally for %s', async (eventId, revenue) => {
    adjustment = 'UPDATE orders SET "totalAmount" = 80;';
    expect((await commissionService.getEventSalesSummary(eventId)).totalRevenue).toBe(revenue);
    expect(await listedRevenue(eventId)).toBe(revenue);
});

test('keeps the entire paid amount for a single-event order despite item rounding', async () => {
    adjustment = `
        UPDATE photos SET "eventId" = 'event-a';
        UPDATE order_items SET price = 33.33;
    `;
    expect((await commissionService.getEventSalesSummary('event-a')).totalRevenue).toBeCloseTo(100);
    expect(await listedRevenue('event-a')).toBeCloseTo(100);
});

test.each(['pending', 'refunded'])('excludes %s orders', async status => {
    adjustment = `UPDATE orders SET status = '${status}';`;
    expect(await commissionService.getEventSalesSummary('event-a')).toMatchObject({ totalOrders: 0, totalRevenue: 0, totalPhotosSold: 0 });
    expect(await listedRevenue('event-a')).toBe(0);
});

test('includes completed orders', async () => {
    adjustment = "UPDATE orders SET status = 'completed';";
    expect((await commissionService.getEventSalesSummary('event-a')).totalRevenue).toBe(30);
    expect(await listedRevenue('event-a')).toBe(30);
});

test('returns zero when an event has no sales or all item prices are zero', async () => {
    expect((await commissionService.getEventSalesSummary('empty')).totalRevenue).toBe(0);
    expect(await listedRevenue('empty')).toBe(0);
    adjustment = 'UPDATE order_items SET price = 0;';
    expect((await commissionService.getEventSalesSummary('event-a')).totalRevenue).toBe(0);
    expect(await listedRevenue('event-a')).toBe(0);
});

test('deducts only reserved or paid withdrawals from the corrected commission', async () => {
    adjustment = `
        INSERT INTO withdrawal_requests ("eventId", amount, status) VALUES
            ('event-a', 1, 'pending'),
            ('event-a', 0.5, 'approved'),
            ('event-a', 0.5, 'paid'),
            ('event-a', 100, 'rejected'),
            ('event-b', 100, 'pending');
    `;
    const balance = await commissionService.getOrganizerEventBalance({ id: 'event-a', organizerCommissionPercentage: 10 });
    expect(balance.commissionTotal).toBe(3);
    expect(balance.reservedOrPaidTotal).toBe(2);
    expect(balance.availableBalance).toBe(1);
});

test('does not expose negative available balances after existing withdrawals', async () => {
    adjustment = "INSERT INTO withdrawal_requests (\"eventId\", amount, status) VALUES ('event-a', 10, 'paid');";
    const balance = await commissionService.getOrganizerEventBalance({ id: 'event-a', organizerCommissionPercentage: 10 });
    expect(balance.commissionTotal).toBe(3);
    expect(balance.availableBalance).toBe(0);
});

const link = (photographerId, fields) => ({
    eventId: 'event-a', photographerId, commissionType: 'percentage', commissionPercentage: 50, fixedAmount: null,
    photographer: { id: photographerId, name: photographerId, email: `${photographerId}@example.com` }, ...fields
});

test('real SQL isolates the organizer and each photographer reserves and open requests on the same event', async () => {
    adjustment = `
        INSERT INTO withdrawal_requests VALUES
            ('event-a', 1, 'pending', 'organizer-a', NULL),
            ('event-a', 5, 'paid', NULL, 'photographer-a'),
            ('event-a', 20, 'rejected', NULL, 'photographer-a'),
            ('event-a', 7, 'pending', NULL, 'photographer-b'),
            ('event-b', 99, 'pending', NULL, 'photographer-a');
    `;
    const event = { id: 'event-a', organizerId: 'organizer-a', organizerCommissionPercentage: 10 };
    const links = [link('photographer-a'), link('photographer-b', { commissionType: 'fixed', commissionPercentage: null, fixedAmount: 40 })];
    EventPhotographer.findAll.mockResolvedValue(links);
    EventPhotographer.findOne.mockImplementation(async ({ where }) => links.find(item => item.photographerId === where.photographerId) || null);
    expect(await commissionService.getOrganizerEventBalance(event)).toMatchObject({
        totalRevenue: 30, commissionTotal: 3, reservedOrPaidTotal: 1, availableBalance: 2
    });
    expect(await commissionService.getEventCommissionBalance(event, 'photographer', { userId: 'photographer-a' })).toMatchObject({
        totalRevenue: 30, commissionTotal: 15, reservedOrPaidTotal: 5, availableBalance: 10
    });
    expect(await commissionService.getEventCommissionBalance(event, 'photographer', { userId: 'photographer-b' })).toEqual({
        commissionType: 'fixed', commissionTotal: 40, reservedOrPaidTotal: 7, availableBalance: 33
    });
    expect(await commissionService.hasOpenWithdrawalRequest(event.id, 'organizer')).toBe(true);
    expect(await commissionService.hasOpenWithdrawalRequest(event.id, 'photographer', { userId: 'photographer-a' })).toBe(false);
    expect(await commissionService.hasOpenWithdrawalRequest(event.id, 'photographer', { userId: 'photographer-b' })).toBe(true);
    expect(await listedRevenue(event.id)).toBe(30);
    const { rows } = await Event.findAndCountAll.mock.results.at(-1).value;
    expect(rows[0].organizerBalance.reservedOrPaidTotal).toBe(1);
    expect(rows[0].requestedAmount).toBe(1);
    expect(rows[0].photographers.map(item => [item.photographerId, item.balance.availableBalance])).toEqual([
        ['photographer-a', 10], ['photographer-b', 33]
    ]);
});

async function listedAs(req) {
    adjustment = `INSERT INTO withdrawal_requests VALUES ('event-a', 5, 'paid', NULL, 'photographer-a');`;
    EventPhotographer.findAll.mockResolvedValue([
        link('photographer-a', { commissionType: 'fixed', commissionPercentage: null, fixedAmount: 40 }),
        link('photographer-b')
    ]);
    const event = { id: 'event-a', organizerCommissionPercentage: 10, setDataValue(key, value) { this[key] = value; } };
    Event.findAndCountAll.mockResolvedValue({ count: 1, rows: [event] });
    const res = { json: jest.fn() };
    await eventController.getAll({ query: {}, ...req }, res, jest.fn());
    return JSON.parse(JSON.stringify(event));
}

test('an event listing hides every sales figure from a fixed-amount photographer and shows only their own link', async () => {
    const event = await listedAs({ userRole: 'fotografo', userId: 'photographer-a' });
    expect(event.photographers).toEqual([expect.objectContaining({
        photographerId: 'photographer-a', commissionType: 'fixed', fixedAmount: 40,
        balance: { commissionType: 'fixed', commissionTotal: 40, reservedOrPaidTotal: 5, availableBalance: 35 }
    })]);
    for (const key of ['totalRevenue', 'paidOrdersCount', 'requestedAmount', 'organizerBalance']) expect(event).not.toHaveProperty(key);
    expect(sequelize.query.mock.calls.some(([sql]) => sql.includes('order_items'))).toBe(false);
});

test('a percentage photographer keeps sales figures but cannot see other photographers', async () => {
    const event = await listedAs({ userRole: 'fotografo', userId: 'photographer-b' });
    expect(event.totalRevenue).toBe(30);
    expect(event.photographers).toHaveLength(1);
    expect(event.photographers[0]).toMatchObject({ photographerId: 'photographer-b', balance: { commissionTotal: 15 } });
});

test('an organizer never sees fixed amounts of photographers', async () => {
    const event = await listedAs({ userRole: 'organizador', userId: 'organizer-a' });
    expect(event.photographers.map(item => item.photographerId)).toEqual(['photographer-a', 'photographer-b']);
    expect(JSON.stringify(event.photographers)).not.toContain('fixedAmount');
    expect(JSON.stringify(event.photographers)).not.toContain('balance');
});

test('the balance of a fixed-amount photographer carries no sales data and a photographer without link is refused', async () => {
    EventPhotographer.findOne.mockResolvedValue(link('photographer-a', { commissionType: 'fixed', commissionPercentage: null, fixedAmount: '12.50' }));
    const balance = await commissionService.getEventCommissionBalance({ id: 'event-a' }, 'photographer', { userId: 'photographer-a' });
    expect(balance).toEqual({ commissionType: 'fixed', commissionTotal: 12.5, reservedOrPaidTotal: 0, availableBalance: 12.5 });
    EventPhotographer.findOne.mockResolvedValue(null);
    await expect(commissionService.getEventCommissionBalance({ id: 'event-a' }, 'photographer', { userId: 'intruder' }))
        .rejects.toMatchObject({ statusCode: 403 });
});

test('a withdrawal of a fixed amount is limited to the fixed amount without exposing revenue', async () => {
    adjustment = `INSERT INTO withdrawal_requests VALUES ('event-a', 5, 'paid', NULL, 'photographer-a');`;
    Event.findByPk.mockResolvedValue({ id: 'event-a', approvalStatus: 'approved' });
    EventPhotographer.findOne.mockResolvedValue(link('photographer-a', { commissionType: 'fixed', commissionPercentage: null, fixedAmount: 40 }));
    User.findByPk.mockResolvedValue({ pixKey: 'pix' });
    WithdrawalRequest.create.mockResolvedValue({ id: 'withdrawal' });
    const send = async amount => {
        const next = jest.fn();
        await withdrawalController.create({ body: { eventId: 'event-a', amount }, userId: 'photographer-a', userRole: 'fotografo' }, { status: jest.fn().mockReturnThis(), json: jest.fn() }, next);
        return next;
    };
    expect(await send(35)).not.toHaveBeenCalled();
    expect(await send(35.01)).toHaveBeenCalledWith(expect.objectContaining({ message: 'Valor solicitado excede o saldo disponível (R$ 35.00)' }));
    const balanceRes = { json: jest.fn() };
    await withdrawalController.getBalance({ params: { eventId: 'event-a' }, query: {}, userId: 'photographer-a', userRole: 'fotografo' }, balanceRes, jest.fn());
    const { balance } = balanceRes.json.mock.calls[0][0].data;
    expect(Object.keys(balance).sort()).toEqual(['availableBalance', 'commissionTotal', 'commissionType', 'reservedOrPaidTotal']);
});

test('percentage changes recalculate all sales but keep previous photographer payouts deducted', async () => {
    adjustment = "INSERT INTO withdrawal_requests VALUES ('event-a', 5, 'paid', NULL, 'photographer');";
    const event = { id: 'event-a' };
    const balanceFor = percentage => {
        EventPhotographer.findOne.mockResolvedValue(link('photographer', { commissionPercentage: percentage }));
        return commissionService.getEventCommissionBalance(event, 'photographer', { userId: 'photographer' });
    };
    expect((await balanceFor(50)).availableBalance).toBe(10);
    expect(await balanceFor(20)).toMatchObject({ commissionTotal: 6, reservedOrPaidTotal: 5, availableBalance: 1 });
    expect((await balanceFor(0)).availableBalance).toBe(0);
});

test.each([
    ['1997.86', 30, 599.36],
    ['1997.84', 30, 599.35],
    ['1.15', 50, 0.58]
])('rounds commission on revenue %s at %s percent to cents', async (revenue, percentage, expected) => {
    sequelize.query
        .mockResolvedValueOnce([{ totalOrders: '1', totalRevenue: revenue, totalPhotosSold: '1' }])
        .mockResolvedValueOnce([{ reservedOrPaidTotal: '0' }]);

    const balance = await commissionService.getOrganizerEventBalance({
        id: 'event-a', organizerCommissionPercentage: percentage
    });

    expect(balance.commissionTotal).toBe(expected);
    expect(balance.availableBalance).toBe(expected);
});

test('subtracts withdrawals in cents from the rounded commission without floating-point residue', async () => {
    sequelize.query
        .mockResolvedValueOnce([{ totalOrders: '1', totalRevenue: '1997.86', totalPhotosSold: '1' }])
        .mockResolvedValueOnce([{ reservedOrPaidTotal: '590.17' }]);

    const balance = await commissionService.getOrganizerEventBalance({
        id: 'event-a', organizerCommissionPercentage: 30
    });

    expect(balance.commissionTotal).toBe(599.36);
    expect(balance.reservedOrPaidTotal).toBe(590.17);
    expect(balance.availableBalance).toBe(9.19);
});

test.each([
    [599.36, 201],
    [599.37, 400]
])('responds with %s withdrawal using the rounded balance (HTTP %s)', async (amount, status) => {
    Event.findByPk.mockResolvedValue({
        id: 'event-a', approvalStatus: 'approved', organizerId: 'organizer-a', organizerCommissionPercentage: 30
    });
    User.findByPk.mockResolvedValue({ pixKey: 'test-pix-key' });
    WithdrawalRequest.create.mockResolvedValue({ id: 'withdrawal-a', amount });
    sequelize.query
        .mockResolvedValueOnce([{ count: '0' }])
        .mockResolvedValueOnce([{ totalOrders: '1', totalRevenue: '1997.86', totalPhotosSold: '1' }])
        .mockResolvedValueOnce([{ reservedOrPaidTotal: '0' }]);
    const res = { status: jest.fn().mockReturnThis(), json: jest.fn() };
    const next = jest.fn();

    await withdrawalController.create({
        body: { eventId: 'event-a', amount }, userId: 'organizer-a', userRole: 'organizador'
    }, res, next);

    if (status === 201) {
        expect(next).not.toHaveBeenCalled();
        expect(res.status).toHaveBeenCalledWith(status);
        expect(WithdrawalRequest.create).toHaveBeenCalledWith(expect.objectContaining({ amount }), expect.objectContaining({ transaction: expect.anything() }));
        expect(res.json).toHaveBeenCalledWith(expect.objectContaining({ success: true }));
    } else {
        expect(WithdrawalRequest.create).not.toHaveBeenCalled();
        expect(next).toHaveBeenCalledWith(expect.objectContaining({
            statusCode: 400,
            message: 'Valor solicitado excede o saldo disponível (R$ 599.36)'
        }));
    }
});

test('courtesy does not add sales, sold files, revenue, commission or withdrawal balance', async () => {
    adjustment = `
        INSERT INTO orders VALUES ('gift', 0, 'courtesy');
        INSERT INTO order_items VALUES ('gift-photo', 'gift', 'photo-a', 0), ('gift-video', 'gift', 'video-b', 0);
    `;
    expect(await commissionService.getEventSalesSummary('event-a')).toMatchObject({
        totalOrders: 1, totalRevenue: 30, totalPhotosSold: 2
    });
    expect(await commissionService.getOrganizerEventBalance({ id: 'event-a', organizerCommissionPercentage: 10 }))
        .toMatchObject({ commissionTotal: 3, availableBalance: 3 });

    const event = { id: 'event-a', setDataValue: jest.fn() };
    Event.findAndCountAll.mockResolvedValue({ count: 1, rows: [event] });
    sequelize.query.mockImplementation(async (sql, { replacements }) => executeSql(
        sql.replace(/:eventIds/g, replacements.eventIds.map(id => `'${id}'`).join(','))
    ));
    const next = jest.fn();
    await eventController.getAll({ query: {}, userRole: 'admin' }, { json: jest.fn() }, next);
    expect(next).not.toHaveBeenCalled();
    expect(event.setDataValue).toHaveBeenCalledWith('paidOrdersCount', 1);
    expect(event.setDataValue).toHaveBeenCalledWith('totalRevenue', 30);
});