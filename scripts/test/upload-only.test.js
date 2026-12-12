'use strict';

jest.mock('../../src/models', () => ({
    User: { findByPk: jest.fn(), findOne: jest.fn(), create: jest.fn(), findAll: jest.fn() },
    Event: { findByPk: jest.fn() },
    EventPhotographer: { findAll: jest.fn(async () => []), findOne: jest.fn(async () => null) },
    Photo: { create: jest.fn() }, MediaFace: {}, OrderItem: {}
}));
jest.mock('../../src/config/jwt', () => ({
    secret: 'upload-only-tests', issuer: 'tests', audience: 'tests', expiresIn: '1h'
}));
jest.mock('../../src/services/s3.service', () => ({ uploadOriginal: jest.fn() }));
jest.mock('../../src/services/image.service', () => ({ getMetadata: jest.fn() }));
jest.mock('../../src/services/rekognition.service', () => ({}));
jest.mock('../../src/services/media-preview.service', () => ({ previewUrls: jest.fn() }));
jest.mock('../../src/utils/logger', () => ({ info: jest.fn(), error: jest.fn() }));
jest.mock('../../src/routes/agenda.routes', () => require('express').Router());
jest.mock('../../src/routes/search.routes', () => {
    const router = require('express').Router();
    router.get('/public', (req, res) => res.json({ success: true }));
    return router;
});
jest.mock('../../src/routes/download.routes', () => require('express').Router());
jest.mock('../../src/routes/order.routes', () => require('express').Router());
jest.mock('../../src/routes/withdrawal.routes', () => require('express').Router());
jest.mock('../../src/routes/video.routes', () => require('express').Router());

const express = require('express');
const request = require('supertest');
const jwt = require('jsonwebtoken');
const config = require('../../src/config/jwt');
const { User, Event, Photo } = require('../../src/models');
const storage = require('../../src/services/s3.service');
const images = require('../../src/services/image.service');
const { errorHandler } = require('../../src/middleware/errorHandler');
const app = express();
app.use(express.json());
app.use('/api', require('../../src/routes'));
app.use(errorHandler);

const userId = '11111111-1111-4111-8111-111111111111';
const eventId = '22222222-2222-4222-8222-222222222222';
let user;
let event;

function token(claims = {}, options = {}) {
    return jwt.sign({ userId, ...claims }, config.secret, {
        issuer: config.issuer, audience: config.audience, ...options
    });
}

function send(method, path, body) {
    return request(app)[method](`/api${path}`).auth(token(), { type: 'bearer' }).send(body);
}

function upload(authToken = token(), fileType = 'image/jpeg') {
    return request(app).post('/api/photos/upload').auth(authToken, { type: 'bearer' })
        .field('eventId', eventId)
        .attach('photos', Buffer.from('photo-test'), { filename: 'photo.jpg', contentType: fileType });
}

beforeEach(() => {
    jest.resetAllMocks();
    user = {
        id: userId, name: 'Upload', email: 'upload@example.com', role: 'uploader',
        isActive: true, validatePassword: jest.fn(async () => true), update: jest.fn(),
        toJSON: () => ({ id: userId, name: user.name, email: user.email, role: user.role })
    };
    event = {
        id: eventId, createdBy: 'another-user', photographerId: 'another-photographer',
        approvalStatus: 'approved', archivedAt: null, increment: jest.fn()
    };
    User.findByPk.mockResolvedValue(user);
    User.findOne.mockResolvedValue(user);
    User.findAll.mockResolvedValue([]);
    Event.findByPk.mockResolvedValue(event);
    Photo.create.mockResolvedValue({ id: 'new-photo' });
    storage.uploadOriginal.mockResolvedValue('private-original-key');
    images.getMetadata.mockResolvedValue({ width: 100, height: 200 });
});

test('login retains the token and user response required by the unchanged uploader', async () => {
    const response = await request(app).post('/api/auth/login').send({
        email: user.email, password: 'test-password'
    });
    expect(response.status).toBe(200);
    expect(response.body).toMatchObject({ success: true, data: { user: { name: 'Upload', role: 'uploader' } } });
    const decoded = jwt.verify(response.body.data.token, config.secret, {
        issuer: config.issuer, audience: config.audience
    });
    expect(decoded.userId).toBe(userId);
    expect(response.body.data.user.password).toBeUndefined();
});

test('the existing multipart upload works in an approved event without granting ownership or exposing originals', async () => {
    const response = await upload();
    expect(response.status).toBe(201);
    expect(response.body).toMatchObject({
        success: true, data: { uploaded: [{ id: 'new-photo', status: 'success' }] }
    });
    expect(JSON.stringify(response.body)).not.toContain('private-original-key');
    expect(Photo.create).toHaveBeenCalledWith(expect.objectContaining({ eventId, uploadedBy: userId }));
    expect(event.increment).toHaveBeenCalledWith('photoCount', { by: 1 });
});

test.each([
    ['pending', null, 409],
    ['approved', new Date(), 409]
])('rejects %s events with archivedAt %s before sending to storage', async (approvalStatus, archivedAt, status) => {
    Object.assign(event, { approvalStatus, archivedAt });
    expect((await upload()).status).toBe(status);
    expect(storage.uploadOriginal).not.toHaveBeenCalled();
    expect(Photo.create).not.toHaveBeenCalled();
});

test('rejects unknown events and inactive accounts', async () => {
    Event.findByPk.mockResolvedValue(null);
    expect((await upload()).status).toBe(404);
    user.isActive = false;
    expect((await upload()).status).toBe(401);
    expect(storage.uploadOriginal).not.toHaveBeenCalled();
});

test('upload authentication and image filtering remain enforced', async () => {
    expect((await upload(token({}, { expiresIn: -1 }))).status).toBe(401);
    expect((await upload(token(), 'video/mp4')).body.message).toContain('Formato de arquivo inválido');
    expect(storage.uploadOriginal).not.toHaveBeenCalled();
});

test.each([
    ['get', '/events'],
    ['get', `/events/${eventId}`],
    ['get', `/events/${eventId}/statistics`],
    ['post', '/events'],
    ['put', `/events/${eventId}`],
    ['get', '/photos/upload'],
    ['get', `/photos/event/${eventId}`],
    ['get', `/photos/event/${eventId}/gallery`],
    ['get', '/photos/photo-id/download'],
    ['delete', '/photos/photo-id'],
    ['post', '/photos/photo-id/retry'],
    ['post', '/videos/upload/start'],
    ['get', '/orders'],
    ['post', '/orders'],
    ['get', '/downloads/token'],
    ['get', '/users'],
    ['post', '/users'],
    ['get', '/agenda'],
    ['get', '/withdrawals'],
    ['get', '/search/public'],
    ['get', '/auth/me'],
    ['post', '/auth/change-password'],
    ['get', `/events?redirect=/photos/upload`]
])('upload-only token cannot use %s %s', async (method, path) => {
    const response = await send(method, path);
    expect(response.status).toBe(403);
    expect(response.body.success).toBe(false);
    expect(storage.uploadOriginal).not.toHaveBeenCalled();
    expect(Event.findByPk).not.toHaveBeenCalled();
});

test('authorization uses the current database role, not a forged or stale JWT role', async () => {
    const response = await request(app).get('/api/events')
        .auth(token({ role: 'admin' }), { type: 'bearer' });
    expect(response.status).toBe(403);
});

test('existing roles and anonymous public behavior are preserved', async () => {
    for (const role of ['admin', 'fotografo', 'organizador']) {
        user.role = role;
        expect((await send('get', '/search/public')).status).toBe(200);
    }
    expect((await request(app).get('/api/search/public')).status).toBe(200);
    expect((await request(app).get('/api/search/public').auth('invalid', { type: 'bearer' })).status).toBe(200);
});

test('a database failure is surfaced instead of granting access', async () => {
    User.findByPk.mockRejectedValue(new Error('Database unavailable'));
    expect((await send('get', '/search/public')).status).toBe(500);
});

test('admin can create upload-only accounts but cannot create admins through user management', async () => {
    user.role = 'admin';
    User.findOne.mockResolvedValue(null);
    User.create.mockResolvedValue({ toJSON: () => ({ role: 'uploader' }) });
    const values = { name: 'Upload', email: 'new-upload@example.com', password: 'test-password', role: 'uploader' };
    const response = await send('post', '/users', values);
    expect(response.status).toBe(201);
    expect(User.create).toHaveBeenCalledWith(expect.objectContaining(values));
    expect((await send('post', '/users', { ...values, role: 'admin' })).status).toBe(400);
    expect(User.create).toHaveBeenCalledTimes(1);
});

test('photographers cannot create upload-only accounts and retain event ownership restrictions', async () => {
    user.role = 'fotografo';
    expect((await send('post', '/users', {
        name: 'Upload', email: 'new-upload@example.com', password: 'test-password', role: 'uploader'
    })).status).toBe(403);
    expect((await upload()).status).toBe(403);
    expect(User.create).not.toHaveBeenCalled();
    expect(storage.uploadOriginal).not.toHaveBeenCalled();
});

test('admin deactivation prevents uploads even with a previously issued token', async () => {
    const uploadToken = token();
    const adminId = '33333333-3333-4333-8333-333333333333';
    const adminToken = token({ userId: adminId });
    User.findByPk.mockImplementation(async id => (
        id === adminId ? { id: adminId, role: 'admin', isActive: true } : user
    ));
    user.update.mockImplementation(async values => Object.assign(user, values));
    const response = await request(app).patch(`/api/users/${userId}/toggle-active`)
        .auth(adminToken, { type: 'bearer' });
    expect(response.status).toBe(200);
    expect(user.isActive).toBe(false);
    expect((await upload(uploadToken)).status).toBe(401);
    expect(storage.uploadOriginal).not.toHaveBeenCalled();
});

test.each(['fotografo', 'organizador'])('admin can replace a %s password without returning it or changing the role', async (role) => {
    const adminId = '33333333-3333-4333-8333-333333333333';
    user.role = role;
    User.findByPk.mockImplementation(async id => (
        id === adminId ? { id: adminId, role: 'admin', isActive: true } : user
    ));
    user.update.mockImplementation(async values => Object.assign(user, values));
    const response = await request(app).patch(`/api/users/${userId}`)
        .auth(token({ userId: adminId }), { type: 'bearer' })
        .send({ password: 'new-test-password', role: 'admin' });
    expect(response.status).toBe(200);
    expect(user.update).toHaveBeenCalledWith(expect.objectContaining({ password: 'new-test-password' }));
    expect(user.role).toBe(role);
    expect(response.body.data.user.password).toBeUndefined();
    expect(JSON.stringify(response.body)).not.toContain('new-test-password');
});

test.each(['fotografo', 'organizador'])('editing a %s without password preserves the existing password', async (role) => {
    const adminId = '33333333-3333-4333-8333-333333333333';
    user.role = role;
    user.password = 'existing-hash';
    User.findByPk.mockImplementation(async id => (
        id === adminId ? { id: adminId, role: 'admin', isActive: true } : user
    ));
    user.update.mockImplementation(async values => Object.assign(user, values));
    const response = await request(app).patch(`/api/users/${userId}`)
        .auth(token({ userId: adminId }), { type: 'bearer' }).send({ name: 'Updated' });
    expect(response.status).toBe(200);
    expect(user.name).toBe('Updated');
    expect(user.password).toBe('existing-hash');
    expect(user.update.mock.calls[0][0]).not.toHaveProperty('password');
});

test('invalid passwords are rejected without echoing the supplied value', async () => {
    user.role = 'admin';
    for (const password of ['', 'short', null, 123456, { secret: 'sensitive' }]) {
        const response = await send('patch', `/users/${userId}`, { password });
        expect(response.status).toBe(400);
        expect(response.body.errors).toEqual(expect.arrayContaining([
            expect.objectContaining({ field: 'password' })
        ]));
        expect(response.body.errors.every(error => !Object.hasOwn(error, 'value'))).toBe(true);
    }
    expect(user.update).not.toHaveBeenCalled();
});

test('only authenticated admins can replace passwords, and only for photographers and organizers', async () => {
    const adminId = '33333333-3333-4333-8333-333333333333';
    User.findByPk.mockImplementation(async id => (
        id === adminId ? { id: adminId, role: 'admin', isActive: true } : user
    ));
    for (const role of ['admin', 'uploader']) {
        user.role = role;
        const response = await request(app).patch(`/api/users/${userId}`)
            .auth(token({ userId: adminId }), { type: 'bearer' }).send({ password: 'new-test-password' });
        expect(response.status).toBe(400);
    }
    for (const role of ['fotografo', 'organizador', 'uploader']) {
        user.role = role;
        expect((await send('patch', `/users/${userId}`, { password: 'new-test-password' })).status).toBe(403);
    }
    expect((await request(app).patch(`/api/users/${userId}`).send({ password: 'new-test-password' })).status).toBe(401);
    expect(user.update).not.toHaveBeenCalled();
});
