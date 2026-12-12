'use strict';

const { sequelize, User, EventPhotographer } = require('../models');
const { QueryTypes } = require('sequelize');
const { fail, getPhotographerLink } = require('./event-access.service');

const OPEN_STATUSES = ['pending', 'approved'];
const RESERVED_OR_PAID_STATUSES = ['pending', 'approved', 'paid'];
const COMMISSION_TYPES = {
    organizer: { id: 'organizerId', percentage: 'organizerCommissionPercentage', role: 'organizador' },
    photographer: { id: 'photographerId', role: 'fotografo' }
};
const PERCENTAGE_FORMAT = /^\d{1,3}(\.\d{1,2})?$/;
const AMOUNT_FORMAT = /^\d{1,8}(\.\d{1,2})?$/;

function commissionFields(type) {
    if (!Object.hasOwn(COMMISSION_TYPES, type)) fail(400, 'Tipo de comissão inválido');
    return COMMISSION_TYPES[type];
}

function normalizePhotographerLink(item) {
    const link = { photographerId: item.photographerId, commissionType: item.commissionType };
    if (link.commissionType === 'percentage') {
        if (!PERCENTAGE_FORMAT.test(String(item.commissionPercentage)) || Number(item.commissionPercentage) > 100) {
            fail(400, 'Informe a comissão do fotógrafo entre 0 e 100, com até duas casas decimais');
        }
        return { ...link, commissionPercentage: item.commissionPercentage, fixedAmount: null };
    }
    if (link.commissionType === 'fixed') {
        if (!AMOUNT_FORMAT.test(String(item.fixedAmount)) || Number(item.fixedAmount) <= 0) {
            fail(400, 'Informe um valor fixo positivo para o fotógrafo, com até duas casas decimais');
        }
        return { ...link, commissionPercentage: null, fixedAmount: item.fixedAmount };
    }
    return fail(400, 'Tipo de comissão do fotógrafo inválido');
}

/**
 * Validates organizer and photographer commissions. `currentPhotographers` are the event's existing
 * links; the returned `photographers` is the full resulting list, or undefined when it is unchanged.
 */
async function validateEventCommissions(body, current = {}, { requirePercentages = false, transaction, currentPhotographers = [] } = {}) {
    const data = {};
    const fields = COMMISSION_TYPES.organizer;
    const id = body[fields.id] !== undefined ? body[fields.id] : current[fields.id] ?? null;
    const percentage = body[fields.percentage] !== undefined ? body[fields.percentage] : current[fields.percentage] ?? null;
    const changed = body[fields.id] !== undefined || body[fields.percentage] !== undefined;
    data[fields.id] = id || null;
    data[fields.percentage] = id ? percentage : null;
    if (!id) {
        if (body[fields.percentage] != null) fail(400, 'Selecione o beneficiário da comissão');
    } else {
        if (percentage !== null || changed || requirePercentages) {
            if (!PERCENTAGE_FORMAT.test(String(percentage)) || Number(percentage) > 100) {
                fail(400, 'Informe a comissão entre 0 e 100, com até duas casas decimais');
            }
        }
        if (requirePercentages || id !== current[fields.id]) {
            const user = await User.findByPk(id, { transaction });
            if (!user || !user.isActive || user.role !== fields.role) {
                fail(400, `Selecione um usuário ativo com perfil ${fields.role}`);
            }
        }
    }

    const provided = body.photographers !== undefined;
    const links = (provided ? body.photographers : currentPhotographers).map(normalizePhotographerLink);
    if (new Set(links.map(link => link.photographerId)).size !== links.length) {
        fail(400, 'Fotógrafo repetido no evento');
    }
    const knownIds = new Set(currentPhotographers.map(link => link.photographerId));
    for (const link of links) {
        if (!requirePercentages && !provided) break;
        if (!requirePercentages && knownIds.has(link.photographerId)) continue;
        const user = await User.findByPk(link.photographerId, { transaction });
        if (!user || !user.isActive || user.role !== COMMISSION_TYPES.photographer.role) {
            fail(400, `Selecione um usuário ativo com perfil ${COMMISSION_TYPES.photographer.role}`);
        }
    }

    const total = Math.round(Number(data[fields.percentage] || 0) * 100) + links
        .filter(link => link.commissionType === 'percentage')
        .reduce((sum, link) => sum + Math.round(Number(link.commissionPercentage) * 100), 0);
    if (total > 10000) fail(400, 'A soma das comissões percentuais não pode ultrapassar 100%');
    if (provided || requirePercentages) data.photographers = links;
    return data;
}

async function getEventPhotographers(eventId, { transaction } = {}) {
    const rows = await EventPhotographer.findAll({ where: { eventId }, transaction });
    return rows.map(row => ({
        photographerId: row.photographerId,
        commissionType: row.commissionType,
        commissionPercentage: row.commissionPercentage,
        fixedAmount: row.fixedAmount
    }));
}

async function syncEventPhotographers(eventId, links, { transaction } = {}) {
    const existing = await EventPhotographer.findAll({ where: { eventId }, transaction });
    const wanted = new Map(links.map(link => [link.photographerId, link]));
    for (const row of existing) {
        if (wanted.has(row.photographerId)) continue;
        const [{ count }] = await sequelize.query(
            `SELECT COUNT(*) AS "count" FROM withdrawal_requests
             WHERE "eventId" = :eventId AND "photographerId" = :photographerId AND status IN (:statuses)`,
            {
                replacements: { eventId, photographerId: row.photographerId, statuses: RESERVED_OR_PAID_STATUSES },
                type: QueryTypes.SELECT,
                transaction
            }
        );
        if (parseInt(count, 10) > 0) fail(409, 'Fotógrafo com resgates solicitados não pode ser removido do evento');
        await row.destroy({ transaction });
    }
    const current = new Map(existing.map(row => [row.photographerId, row]));
    for (const link of links) {
        const row = current.get(link.photographerId);
        if (row) await row.update(link, { transaction });
        else await EventPhotographer.create({ ...link, eventId }, { transaction });
    }
}

/**
 * Aggregate sales summary for an event (paid/completed orders only).
 * Independent from the totalRevenue query in event.controller.js#getAll —
 * kept separate on purpose so that listing behavior stays unchanged.
 */
async function getEventSalesSummary(eventId, { transaction } = {}) {
    const [row] = await sequelize.query(
        `
        SELECT
            COUNT(*) AS "totalOrders",
            COALESCE(SUM(sub."eventRevenue"), 0) AS "totalRevenue",
            COALESCE(SUM(sub."itemCount"), 0) AS "totalPhotosSold"
        FROM (
            SELECT o.id AS "orderId",
                o."totalAmount" * SUM(oi.price) / NULLIF((
                    SELECT SUM(all_items.price)
                    FROM order_items all_items
                    WHERE all_items."orderId" = o.id
                ), 0) AS "eventRevenue",
                COUNT(oi.id) AS "itemCount"
            FROM orders o
            INNER JOIN order_items oi ON oi."orderId" = o.id
            INNER JOIN photos p ON p.id = oi."photoId"
            WHERE p."eventId" = :eventId
            AND o.status IN ('paid', 'completed')
            GROUP BY o.id, o."totalAmount"
        ) sub
        `,
        { replacements: { eventId }, type: QueryTypes.SELECT, transaction }
    );

    const totalOrders = parseInt(row.totalOrders, 10) || 0;
    const totalRevenue = parseFloat(row.totalRevenue) || 0;
    const totalPhotosSold = parseInt(row.totalPhotosSold, 10) || 0;

    return {
        totalOrders,
        totalRevenue,
        totalPhotosSold,
        avgPhotosPerOrder: totalOrders > 0 ? totalPhotosSold / totalOrders : 0,
        avgOrderValue: totalOrders > 0 ? totalRevenue / totalOrders : 0
    };
}

function calculateCommissionBalance(revenue, percentage, reservedOrPaidTotal) {
    const commissionPercentage = Number(percentage) || 0;
    const commissionInCents = Number(revenue) * commissionPercentage;
    // Compensate for binary precision at half-cent rounding boundaries.
    const commissionTotalCents = Math.round(
        commissionInCents + Number.EPSILON * Math.max(1, Math.abs(commissionInCents))
    );
    const reservedOrPaidTotalCents = Math.round((Number(reservedOrPaidTotal) || 0) * 100);
    return {
        commissionPercentage,
        commissionTotal: commissionTotalCents / 100,
        reservedOrPaidTotal: reservedOrPaidTotalCents / 100,
        availableBalance: Math.max(commissionTotalCents - reservedOrPaidTotalCents, 0) / 100
    };
}

function calculateFixedBalance(fixedAmount, reservedOrPaidTotal) {
    const fixedCents = Math.round(Number(fixedAmount) * 100);
    const reservedOrPaidTotalCents = Math.round((Number(reservedOrPaidTotal) || 0) * 100);
    return {
        commissionType: 'fixed',
        commissionTotal: fixedCents / 100,
        reservedOrPaidTotal: reservedOrPaidTotalCents / 100,
        availableBalance: Math.max(fixedCents - reservedOrPaidTotalCents, 0) / 100
    };
}

function beneficiaryCondition(type) {
    const { id } = commissionFields(type);
    return type === 'photographer' ? `"${id}" = :userId` : `"${id}" IS NOT NULL`;
}

async function reservedOrPaidTotal(eventId, type, userId, { transaction } = {}) {
    const [row] = await sequelize.query(
        `
        SELECT COALESCE(SUM(amount), 0) AS "reservedOrPaidTotal"
        FROM withdrawal_requests
        WHERE "eventId" = :eventId
        AND ${beneficiaryCondition(type)}
        AND status IN (:statuses)
        `,
        {
            replacements: { eventId, userId, statuses: RESERVED_OR_PAID_STATUSES },
            type: QueryTypes.SELECT,
            transaction
        }
    );
    return row.reservedOrPaidTotal;
}

/**
 * Commission balance of the organizer or of one photographer (`userId`). Fixed-amount photographers
 * get no sales figures at all, so nothing in the result reveals the event's revenue.
 */
async function getEventCommissionBalance(event, type, { transaction, userId } = {}) {
    const fields = commissionFields(type);
    if (type === 'photographer') {
        const link = await getPhotographerLink(event.id, userId, { transaction });
        if (!link) fail(403, 'Você não é o beneficiário desta comissão');
        const reserved = await reservedOrPaidTotal(event.id, type, userId, { transaction });
        if (link.commissionType === 'fixed') return calculateFixedBalance(link.fixedAmount, reserved);
        const salesSummary = await getEventSalesSummary(event.id, { transaction });
        return {
            ...salesSummary,
            commissionType: 'percentage',
            ...calculateCommissionBalance(salesSummary.totalRevenue, link.commissionPercentage, reserved)
        };
    }
    const salesSummary = await getEventSalesSummary(event.id, { transaction });
    return {
        ...salesSummary,
        ...calculateCommissionBalance(
            salesSummary.totalRevenue, event[fields.percentage], await reservedOrPaidTotal(event.id, type, userId, { transaction })
        )
    };
}

/**
 * Whether the beneficiary already has a withdrawal request awaiting resolution
 * (pending or approved) — used to enforce "one open request at a time".
 */
async function hasOpenWithdrawalRequest(eventId, type = 'organizer', { transaction, userId } = {}) {
    const [row] = await sequelize.query(
        `
        SELECT COUNT(*) AS "count"
        FROM withdrawal_requests
        WHERE "eventId" = :eventId
        AND ${beneficiaryCondition(type)}
        AND status IN (:statuses)
        `,
        {
            replacements: { eventId, userId, statuses: OPEN_STATUSES },
            type: QueryTypes.SELECT,
            transaction
        }
    );

    return parseInt(row.count, 10) > 0;
}

module.exports = {
    commissionFields,
    validateEventCommissions,
    calculateCommissionBalance,
    calculateFixedBalance,
    getEventPhotographers,
    syncEventPhotographers,
    getEventSalesSummary,
    getEventCommissionBalance,
    getOrganizerEventBalance: (event, options) => getEventCommissionBalance(event, 'organizer', options),
    hasOpenWithdrawalRequest
};
