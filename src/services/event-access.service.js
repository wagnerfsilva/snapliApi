'use strict';

const { Op, literal } = require('sequelize');

const models = () => require('../models');

function fail(statusCode, message) {
    const error = new Error(message);
    error.statusCode = statusCode;
    throw error;
}

function eventScope(req) {
    if (req.userRole === 'admin') return {};
    if (req.userRole === 'organizador') return { organizerId: req.userId };
    if (req.userRole === 'fotografo') {
        const userId = models().sequelize.escape(req.userId);
        return {
            [Op.or]: [
                { createdBy: req.userId },
                { id: { [Op.in]: literal(`(SELECT "eventId" FROM event_photographers WHERE "photographerId" = ${userId})`) } }
            ]
        };
    }
    fail(403, 'Acesso negado ao evento');
}

function getPhotographerLink(eventId, userId, { transaction } = {}) {
    return models().EventPhotographer.findOne({ where: { eventId, photographerId: userId }, transaction });
}

async function assertEventAccess(req, event, operational = false) {
    if (!event) fail(404, 'Evento não encontrado');
    let allowed = req.userRole === 'admin'
        || (!operational && req.userRole === 'organizador' && event.organizerId === req.userId);
    if (!allowed && req.userRole === 'fotografo') {
        allowed = event.createdBy === req.userId || Boolean(await getPhotographerLink(event.id, req.userId));
    }
    if (!allowed) fail(403, 'Acesso negado ao evento');
    if (operational && event.approvalStatus !== 'approved') {
        fail(409, 'Evento aguardando aprovação do administrador');
    }
}

// Photographers paid a fixed amount must never see anything about the event's sales.
async function hidesSales(req, eventId, options) {
    if (req.userRole !== 'fotografo') return false;
    return (await getPhotographerLink(eventId, req.userId, options))?.commissionType === 'fixed';
}

async function fixedCommissionEventIds(userId) {
    const links = await models().EventPhotographer.findAll({
        where: { photographerId: userId, commissionType: 'fixed' },
        attributes: ['eventId'],
        raw: true
    });
    return links.map(link => link.eventId);
}

function isEventAvailable(event) {
    return Boolean(event && event.approvalStatus === 'approved' && event.isActive && !event.archivedAt);
}

module.exports = {
    eventScope, assertEventAccess, getPhotographerLink, hidesSales, fixedCommissionEventIds, isEventAvailable, fail
};
