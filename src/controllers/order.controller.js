const { Order, OrderItem, Photo, Event, sequelize } = require('../models');
const emailService = require('../services/email.service');
const pixService = require('../services/pix.service');
const logger = require('../utils/logger');
const crypto = require('crypto');
const { quoteVideos } = require('../services/video-pricing.service');
const { Op, fn, col, where } = require('sequelize');
const { isEventAvailable, assertEventAccess, hidesSales, fixedCommissionEventIds } = require('../services/event-access.service');

exports.listCourtesyOrders = async (req, res) => {
    try {
        const limit = Number(req.query.limit || 20);
        const offset = Number(req.query.offset || 0);
        const { count, rows } = await Order.findAndCountAll({
            where: { status: 'courtesy' },
            attributes: ['id', 'customerName', 'createdAt', 'downloadExpiresAt', 'downloadToken'],
            include: [{ model: OrderItem, as: 'items', attributes: ['id'] }],
            distinct: true,
            limit,
            offset,
            order: [['createdAt', 'DESC'], ['id', 'DESC']]
        });
        const frontendUrl = process.env.FRONTEND_URL || 'http://localhost:5173';
        return res.json({
            success: true,
            orders: rows.map(order => ({
                id: order.id,
                customerName: order.customerName,
                itemCount: order.items.length,
                createdAt: order.createdAt,
                downloadExpiresAt: order.downloadExpiresAt,
                downloadUrl: order.downloadToken ? `${frontendUrl}/downloads/${order.downloadToken}` : null
            })),
            total: count,
            limit,
            offset
        });
    } catch (error) {
        logger.error('Erro ao listar cortesias', { error: error.message });
        return res.status(500).json({ error: 'Erro ao listar cortesias' });
    }
};

exports.deleteCourtesyOrder = async (req, res) => {
    try {
        // The order_items FK cascades in the same statement; original media is never deleted.
        const deleted = await Order.destroy({
            where: { id: req.params.orderId, status: 'courtesy' }
        });
        if (!deleted) {
            return res.status(404).json({ error: 'Pedido cortesia não encontrado' });
        }
        logger.info('Pedido cortesia removido', { orderId: req.params.orderId, removedBy: req.userId });
        return res.json({ success: true, message: 'Cortesia removida. O link de download foi desativado.' });
    } catch (error) {
        logger.error('Erro ao remover cortesia', { error: error.message, orderId: req.params.orderId });
        return res.status(500).json({ error: 'Erro ao remover cortesia' });
    }
};

exports.createCourtesyOrder = async (req, res) => {
    const { customerName, customerEmail, items } = req.body;
    if (typeof customerName !== 'string' || !customerName.trim() || customerName.trim().length > 255) {
        return res.status(400).json({ error: 'Nome do destinatario e obrigatorio (ate 255 caracteres)' });
    }
    const email = typeof customerEmail === 'string' ? customerEmail.trim() : customerEmail;
    if (!Array.isArray(items) || !items.length || items.length > 1000) {
        return res.status(400).json({ error: 'Selecione entre 1 e 1000 arquivos' });
    }
    const photoIds = items.map(item => item?.photoId);
    if (photoIds.some(id => typeof id !== 'string') || new Set(photoIds).size !== photoIds.length) {
        return res.status(400).json({ error: 'Itens invalidos ou duplicados no pedido' });
    }

    try {
        const order = await sequelize.transaction(async transaction => {
            const photos = await Photo.findAll({
                where: { id: photoIds },
                include: [{ model: Event, as: 'event', required: true }],
                transaction,
                lock: transaction.LOCK.SHARE
            });
            if (photos.length !== photoIds.length || photos.some(photo =>
                photo.processingStatus !== 'completed' || !photo.originalKey || !isEventAvailable(photo.event) ||
                (photo.mediaType === 'video' && (!photo.event.videoEnabled || !photo.previewKey))
            )) {
                return null;
            }
            const created = await Order.create({
                customerName: customerName.trim(),
                customerEmail: email || null,
                createdBy: req.userId,
                status: 'courtesy',
                totalAmount: 0,
                paidAt: null,
                paymentId: null,
                paymentMethod: null,
                paymentLink: null,
                downloadToken: crypto.randomBytes(32).toString('hex'),
                downloadExpiresAt: new Date(Date.now() + 90 * 24 * 60 * 60 * 1000)
            }, { transaction });
            await OrderItem.bulkCreate(photoIds.map(photoId => ({
                orderId: created.id, photoId, price: 0
            })), { transaction, validate: true });
            return created;
        });
        if (!order) {
            return res.status(400).json({ error: 'Um ou mais arquivos estao indisponiveis para cortesia. Refaca a busca.' });
        }
        logger.info('Pedido cortesia criado', { orderId: order.id, createdBy: req.userId, itemCount: items.length });
        return res.status(201).json({
            success: true,
            order: {
                id: order.id,
                status: order.status,
                customerName: order.customerName,
                itemCount: items.length,
                downloadUrl: `${process.env.FRONTEND_URL || 'http://localhost:5173'}/downloads/${order.downloadToken}`,
                downloadExpiresAt: order.downloadExpiresAt
            }
        });
    } catch (error) {
        logger.error('Erro ao criar pedido cortesia', { error: error.message, createdBy: req.userId });
        return res.status(500).json({ error: 'Erro ao criar pedido cortesia' });
    }
};

/**
 * Create new order
 */
exports.createOrder = async (req, res) => {
    try {
        const { customerName, customerEmail, items } = req.body;

        // Validations
        if (!customerName || typeof customerEmail !== 'string' || !customerEmail.trim() || !Array.isArray(items) || items.length === 0) {
            return res.status(400).json({
                error: 'Nome, email e itens são obrigatórios'
            });
        }

        // Calculate total amount and validate photos
        const photoIds = items.map(item => item?.photoId);

        if (items.length > 1000 || new Set(photoIds).size !== items.length || photoIds.some(id => typeof id !== 'string')) {
            return res.status(400).json({ error: 'Itens invalidos ou duplicados no pedido' });
        }

        const photos = await Photo.findAll({
            where: { id: photoIds },
            include: [{
                model: Event,
                as: 'event',
                attributes: ['id', 'name', 'pricePerPhoto', 'pricingPackages', 'allPhotosPrice', 'photoCount', 'freePhotosCount', 'freeVideosCount', 'isActive', 'approvalStatus', 'archivedAt', 'videoEnabled', 'pricePerVideo', 'videoPricingPackages', 'allVideosPrice']
            }]
        });

        if (photos.length !== items.length) {
            return res.status(404).json({ error: 'Algumas fotos não foram encontradas' });
        }

        for (const photo of photos) {
            if (!isEventAvailable(photo.event)) {
                return res.status(photo.event?.approvalStatus === 'approved' ? 400 : 409).json({ error: 'Evento indisponível para compra. Refaça a busca.' });
            }
            if (photo.mediaType === 'video' && (photo.processingStatus !== 'completed' || !photo.previewKey || !photo.event?.isActive)) {
                return res.status(400).json({ error: 'Video indisponivel para compra' });
            }
        }

        const now = new Date();
        const recentPurchase = await Order.findOne({
            attributes: ['id'],
            where: {
                [Op.and]: [
                    where(fn('lower', fn('trim', col('Order.customerEmail'))), customerEmail.trim().toLowerCase())
                ],
                status: { [Op.in]: ['paid', 'completed'] },
                paidAt: { [Op.between]: [new Date(now.getTime() - 7 * 24 * 60 * 60 * 1000), now] }
            },
            include: [{
                model: OrderItem,
                as: 'items',
                attributes: [],
                required: true,
                where: { photoId: { [Op.in]: photoIds } }
            }],
            subQuery: false
        });

        if (recentPurchase) {
            logger.info('Nova compra bloqueada por arquivos ja adquiridos nos ultimos 7 dias', {
                previousOrderId: recentPurchase.id
            });
            return res.status(409).json({
                code: 'RECENT_PURCHASE_OVERLAP',
                error: 'Você já possui uma compra paga com arquivos deste carrinho nos últimos 7 dias. Uma nova cobrança não será gerada.'
            });
        }

        // Group photos by event, preservando a ordem original de `items` (define quais fotos ficam grátis)
        const photoById = {};
        photos.forEach(photo => {
            photoById[photo.id] = photo;
        });

        const eventMap = {};
        items.forEach(item => {
            const photo = photoById[item.photoId];
            if (!photo) return;
            const evId = `${photo.eventId}:${photo.mediaType || 'photo'}`;
            if (!eventMap[evId]) {
                eventMap[evId] = { event: photo.event, photos: [] };
            }
            eventMap[evId].photos.push(photo);
        });

        let totalAmount = 0;
        // Map photoId → applied per-photo price for this event group
        const photoPrice = {};

        for (const evId of Object.keys(eventMap)) {
            const { event, photos: groupPhotos } = eventMap[evId];
            const itemCount = groupPhotos.length;
            if (groupPhotos[0].mediaType === 'video') {
                let quote;
                try {
                    quote = quoteVideos(itemCount, event);
                } catch (error) {
                    return res.status(400).json({ error: error.message });
                }
                totalAmount += quote.total;
                groupPhotos.forEach((photo, index) => {
                    photoPrice[photo.id] = quote.itemPrices[index];
                });
                continue;
            }
            const pricePerPhoto = parseFloat(event.pricePerPhoto) || 10;
            const pricingPackages = event.pricingPackages;
            const allPhotosPrice = event.allPhotosPrice ? parseFloat(event.allPhotosPrice) : null;

            // Fotos grátis: não entram no cálculo de pacotes/individual, sempre sobra ao menos 1 foto paga
            const freeCount = Math.max(0, Math.min(event.freePhotosCount || 0, itemCount - 1));
            const paidCount = itemCount - freeCount;

            const priceOptions = [];

            // Option 1: Individual
            priceOptions.push({ type: 'individual', price: paidCount * pricePerPhoto });

            // Option 2: Package pricing (greedy bin-packing)
            if (pricingPackages && Array.isArray(pricingPackages) && pricingPackages.length > 0) {
                const sortedPackages = [...pricingPackages].sort((a, b) => b.quantity - a.quantity);
                let remaining = paidCount;
                let packagePrice = 0;
                for (const pkg of sortedPackages) {
                    while (remaining >= pkg.quantity) {
                        packagePrice += parseFloat(pkg.price);
                        remaining -= pkg.quantity;
                    }
                }
                if (remaining > 0) packagePrice += remaining * pricePerPhoto;
                priceOptions.push({ type: 'package', price: packagePrice });
            }

            // Option 3: All photos price ceiling
            if (allPhotosPrice) {
                priceOptions.push({ type: 'all', price: allPhotosPrice });
            }

            const bestOption = priceOptions.reduce((best, cur) => cur.price < best.price ? cur : best);
            const groupTotal = bestOption.price;
            const appliedPricePerPhoto = groupTotal / paidCount;

            totalAmount += groupTotal;

            logger.info(`Pricing for event ${event.name}: ${itemCount} photos (${freeCount} grátis) → ${bestOption.type} = R$${groupTotal.toFixed(2)}`);

            groupPhotos.forEach((photo, index) => {
                photoPrice[photo.id] = index < freeCount ? 0 : appliedPricePerPhoto;
            });
        }

        const eventCount = new Set(photos.map(photo => photo.eventId)).size;
        totalAmount = Math.round(totalAmount * 100) / 100;

        logger.info(`Pedido com ${items.length} foto(s) de ${eventCount} evento(s). Total: R$${totalAmount.toFixed(2)}`);

        // Create order
        const orderData = {
            customerName,
            customerEmail,
            status: 'pending',
            totalAmount
        };

        const order = await Order.create(orderData);

        // Create order items
        const orderItems = await Promise.all(
            items.map(item =>
                OrderItem.create({
                    orderId: order.id,
                    photoId: item.photoId,
                    price: photoPrice[item.photoId] || 0
                })
            )
        );

        logger.info(`Pedido criado: ${order.id} - ${customerEmail}`);

        // Reload order with items for email
        const orderWithItems = await Order.findByPk(order.id, {
            include: [{
                model: OrderItem,
                as: 'items'
            }]
        });

        // Criar cobrança PIX no Asaas
        let pixPayment;
        let pixError = null;
        try {
            pixPayment = await pixService.createPixPayment({
                customerName,
                customerEmail,
                amount: totalAmount,
                orderId: order.id,
                description: `Pedido #${order.id.substring(0, 8)} - ${items.length} arquivo(s)${eventCount > 1 ? ` de ${eventCount} evento(s)` : ''}`
            });

            // Salvar dados do pagamento no pedido
            await order.update({
                paymentId: pixPayment.id,
                paymentMethod: 'PIX',
                paymentLink: pixPayment.invoiceUrl
            });

            logger.info('Cobrança PIX criada', {
                orderId: order.id,
                paymentId: pixPayment.id
            });

        } catch (error) {
            pixError = error.message;
            logger.error('Erro ao criar cobrança PIX', {
                error: error.message,
                orderId: order.id
            });
        }

        // Retornar pedido com dados do PIX
        return res.status(201).json({
            success: true,
            order: {
                id: order.id,
                customerName: order.customerName,
                customerEmail: order.customerEmail,
                status: order.status,
                totalAmount: order.totalAmount,
                itemCount: items.length,
                paymentId: pixPayment?.id,
                paymentLink: pixPayment?.invoiceUrl
            },
            payment: pixPayment ? {
                pixQrCode: pixPayment.pixQrCode,
                pixCopyPaste: pixPayment.pixCopyPaste,
                expiresAt: pixPayment.expirationDate
            } : null,
            pixError: pixError,
            message: pixPayment
                ? 'Pedido criado. Realize o pagamento para liberar o download.'
                : `Pedido criado, mas houve erro ao gerar pagamento PIX: ${pixError}`
        });

    } catch (error) {
        logger.error('Erro ao criar pedido:', error);
        res.status(500).json({ error: 'Erro ao criar pedido' });
    }
};

/**
 * Get order by ID
 */
exports.getOrder = async (req, res) => {
    try {
        const { orderId } = req.params;

        const order = await Order.findByPk(orderId, {
            include: [
                {
                    model: OrderItem,
                    as: 'items',
                    include: [{
                        model: Photo,
                        as: 'photo',
                        include: [{
                            model: Event,
                            as: 'event',
                            attributes: ['id', 'name', 'date']
                        }]
                    }]
                }
            ]
        });

        if (!order) {
            return res.status(404).json({ error: 'Pedido não encontrado' });
        }

        if (order.status === 'courtesy' && req.userRole !== 'admin') {
            return res.status(403).json({ error: 'Apenas administradores podem consultar pedidos cortesia' });
        }

        res.json({
            order: {
                id: order.id,
                customerName: order.customerName,
                customerEmail: order.customerEmail,
                status: order.status,
                totalAmount: order.totalAmount,
                paidAt: order.paidAt,
                createdAt: order.createdAt
            },
            items: order.items.map(item => ({
                id: item.id,
                photoId: item.photoId,
                price: item.price,
                photo: {
                    id: item.photo.id,
                    originalFilename: item.photo.originalFilename,
                    event: item.photo.event
                }
            }))
        });

    } catch (error) {
        logger.error('Erro ao buscar pedido:', error);
        res.status(500).json({ error: 'Erro ao buscar pedido' });
    }
};

/**
 * List orders, excluding courtesy for non-admin users
 */
exports.listOrders = async (req, res) => {
    try {
        const { status, limit = 50, offset = 0 } = req.query;

        if (req.userRole === 'fotografo' && (await fixedCommissionEventIds(req.userId)).length) {
            return res.status(403).json({ error: 'Acesso negado' });
        }

        const where = {};
        if (status) {
            where.status = status;
        }
        if (req.userRole !== 'admin') {
            if (status === 'courtesy') {
                return res.status(403).json({ error: 'Apenas administradores podem listar pedidos cortesia' });
            }
            where[Op.and] = [{ status: { [Op.ne]: 'courtesy' } }];
        }

        const safeLimit  = Math.min(Math.max(parseInt(limit)  || 50, 1), 100);
        const safeOffset = Math.max(parseInt(offset) || 0, 0);

        const orders = await Order.findAll({
            where,
            limit: safeLimit,
            offset: safeOffset,
            order: [['createdAt', 'DESC']],
            include: [
                {
                    model: OrderItem,
                    as: 'items',
                    attributes: ['id']
                }
            ]
        });

        res.json({
            orders: orders.map(order => ({
                id: order.id,
                customerName: order.customerName,
                customerEmail: order.customerEmail,
                status: order.status,
                totalAmount: order.totalAmount,
                itemCount: order.items.length,
                paidAt: order.paidAt,
                createdAt: order.createdAt
            })),
            total: orders.length
        });

    } catch (error) {
        logger.error('Erro ao listar pedidos:', error);
        res.status(500).json({ error: 'Erro ao listar pedidos' });
    }
};

/**
 * Valida status de pagamento PIX
 */
exports.validatePayment = async (req, res) => {
    try {
        const { orderId } = req.params;

        const order = await Order.findByPk(orderId);

        if (!order) {
            return res.status(404).json({ error: 'Pedido não encontrado' });
        }

        if (order.status === 'courtesy') {
            return res.status(400).json({ error: 'Pedido cortesia nao possui pagamento' });
        }

        // Se já está pago, retorna sucesso
        if (order.status === 'paid') {
            return res.json({
                success: true,
                paid: true,
                order: {
                    id: order.id,
                    status: order.status,
                    paidAt: order.paidAt,
                    downloadToken: order.downloadToken,
                    downloadUrl: `${process.env.FRONTEND_URL || 'http://localhost:5173'}/downloads/${order.downloadToken}`
                }
            });
        }

        // Consulta status no Asaas
        if (order.paymentId) {
            const paymentStatus = await pixService.validatePixPayment(order.paymentId);

            if (paymentStatus.paid) {
                // Atualiza pedido para pago
                order.status = 'paid';
                order.paidAt = paymentStatus.paidAt || new Date();
                order.downloadToken = crypto.randomBytes(32).toString('hex');
                order.downloadExpiresAt = new Date(Date.now() + 90 * 24 * 60 * 60 * 1000);
                await order.save();

                // Recarrega pedido com itens para o email
                const orderWithItems = await Order.findByPk(order.id, {
                    include: [{ model: OrderItem, as: 'items' }]
                });

                // Envia email com link de download (não bloqueia confirmação)
                try {
                    await emailService.sendDownloadEmail(orderWithItems);
                } catch (emailError) {
                    logger.error('Falha ao enviar email de download (pagamento já confirmado)', {
                        orderId: order.id,
                        error: emailError.message
                    });
                }

                logger.info('Pagamento confirmado', {
                    orderId: order.id,
                    paymentId: order.paymentId
                });

                return res.json({
                    success: true,
                    paid: true,
                    order: {
                        id: order.id,
                        status: order.status,
                        paidAt: order.paidAt,
                        downloadToken: order.downloadToken,
                        downloadUrl: `${process.env.FRONTEND_URL || 'http://localhost:5173'}/downloads/${order.downloadToken}`
                    }
                });
            }
        }

        // Ainda aguardando pagamento
        res.json({
            success: true,
            paid: false,
            message: 'Aguardando confirmação do pagamento'
        });

    } catch (error) {
        logger.error('Erro ao validar pagamento:', error);
        res.status(500).json({ error: 'Erro ao validar pagamento' });
    }
};

/**
 * Busca QR Code PIX de um pedido
 */
exports.getPixQrCode = async (req, res) => {
    try {
        const { orderId } = req.params;

        const order = await Order.findByPk(orderId, {
            include: [{
                model: OrderItem,
                as: 'items',
                attributes: ['id']
            }]
        });

        if (!order) {
            return res.status(404).json({ error: 'Pedido não encontrado' });
        }

        if (order.status === 'courtesy') {
            return res.status(400).json({ error: 'Pedido cortesia nao possui pagamento' });
        }

        // Se não tem paymentId, tenta criar o pagamento PIX agora
        if (!order.paymentId) {
            logger.info('Pedido sem paymentId, tentando criar cobrança PIX', { orderId });

            try {
                const pixPayment = await pixService.createPixPayment({
                    customerName: order.customerName,
                    customerEmail: order.customerEmail,
                    amount: order.totalAmount,
                    orderId: order.id,
                    description: `Pedido #${order.id.substring(0, 8)} - ${order.items?.length || 1} foto(s)`
                });

                await order.update({
                    paymentId: pixPayment.id,
                    paymentMethod: 'PIX',
                    paymentLink: pixPayment.invoiceUrl
                });

                logger.info('Cobrança PIX criada via getPixQrCode', {
                    orderId: order.id,
                    paymentId: pixPayment.id
                });

                return res.json({
                    success: true,
                    payment: {
                        pixQrCode: pixPayment.pixQrCode,
                        pixCopyPaste: pixPayment.pixCopyPaste
                    }
                });
            } catch (pixError) {
                logger.error('Erro ao criar cobrança PIX no retry', {
                    orderId,
                    error: pixError.message
                });
                return res.status(500).json({
                    error: `Erro ao gerar pagamento PIX: ${pixError.message}`
                });
            }
        }

        // Se já tem paymentId, busca o QR Code
        const pixData = await pixService.getPixQrCode(order.paymentId);

        res.json({
            success: true,
            payment: {
                pixQrCode: pixData.pixQrCode,
                pixCopyPaste: pixData.pixCopyPaste
            }
        });

    } catch (error) {
        logger.error('Erro ao buscar QR Code:', error);
        res.status(500).json({ error: 'Erro ao buscar QR Code' });
    }
};

/**
 * Webhook do Asaas para notificações de pagamento
 */
exports.asaasWebhook = async (req, res) => {
    try {
        // Verificar autenticidade da requisição via token do Asaas
        const webhookToken = process.env.ASAAS_WEBHOOK_TOKEN;
        if (webhookToken) {
            const receivedToken = req.headers['asaas-access-token'];
            const tokenOk = receivedToken &&
                receivedToken.length === webhookToken.length &&
                require('crypto').timingSafeEqual(
                    Buffer.from(receivedToken),
                    Buffer.from(webhookToken)
                );
            if (!tokenOk) {
                logger.warn('Webhook rejeitado: token inválido ou ausente', {
                    ip: req.ip
                });
                return res.status(401).json({ error: 'Unauthorized' });
            }
        } else {
            logger.warn('ASAAS_WEBHOOK_TOKEN não configurado — verificação de autenticidade desativada');
        }

        const webhookData = req.body;

        logger.info('Webhook recebido do Asaas', { event: webhookData.event });

        const result = await pixService.handleAsaasWebhook(webhookData);

        if (result.processed && result.externalReference) {
            // Busca o pedido pelo ID
            const order = await Order.findByPk(result.externalReference);

            if (order?.status === 'courtesy') {
                logger.warn('Webhook ignorado para pedido cortesia', { orderId: order.id });
                return res.status(200).json({ received: true, ignored: true });
            }

            if (order && order.status !== 'paid') {
                // Atualiza pedido para pago
                order.status = 'paid';
                order.paidAt = new Date();
                order.downloadToken = crypto.randomBytes(32).toString('hex');
                order.downloadExpiresAt = new Date(Date.now() + 90 * 24 * 60 * 60 * 1000);
                await order.save();

                // Recarrega pedido com itens para o email
                const orderWithItems = await Order.findByPk(order.id, {
                    include: [{ model: OrderItem, as: 'items' }]
                });

                // Envia email com link de download (não bloqueia webhook)
                try {
                    await emailService.sendDownloadEmail(orderWithItems);
                } catch (emailError) {
                    logger.error('Falha ao enviar email de download via webhook', {
                        orderId: order.id,
                        error: emailError.message
                    });
                }

                logger.info('Pedido atualizado via webhook', {
                    orderId: order.id,
                    paymentId: result.paymentId
                });
            }
        }

        // Sempre retorna 200 para o Asaas
        res.status(200).json({ received: true });

    } catch (error) {
        logger.error('Erro ao processar webhook:', error);
        res.status(200).json({ received: true }); // Retorna 200 mesmo com erro
    }
};

/**
 * Confirmação manual de pagamento (DEV MODE)
 */
exports.confirmPaymentManually = async (req, res) => {
    try {
        if (process.env.NODE_ENV !== 'development') {
            return res.status(403).json({
                error: 'Endpoint disponível apenas em desenvolvimento'
            });
        }

        const { orderId } = req.params;

        const order = await Order.findByPk(orderId);

        if (!order) {
            return res.status(404).json({ error: 'Pedido não encontrado' });
        }

        if (order.status === 'paid') {
            return res.status(400).json({ error: 'Pedido já está pago' });
        }

        if (order.status === 'courtesy') {
            return res.status(400).json({ error: 'Pedido cortesia nao possui pagamento' });
        }

        // Confirma pagamento manualmente
        if (order.paymentId) {
            await pixService.confirmPixPaymentManually(order.paymentId);
        }

        order.status = 'paid';
        order.paidAt = new Date();
        order.downloadToken = crypto.randomBytes(32).toString('hex');
        order.downloadExpiresAt = new Date(Date.now() + 90 * 24 * 60 * 60 * 1000);
        await order.save();

        try {
            await emailService.sendDownloadEmail(order);
        } catch (emailError) {
            logger.error('Falha ao enviar email de download (confirmação manual)', {
                orderId: order.id,
                error: emailError.message
            });
        }

        logger.info('Pagamento confirmado manualmente (DEV)', {
            orderId: order.id
        });

        res.json({
            success: true,
            order: {
                id: order.id,
                status: order.status,
                paidAt: order.paidAt,
                downloadToken: order.downloadToken,
                downloadUrl: `${process.env.FRONTEND_URL || 'http://localhost:5173'}/downloads/${order.downloadToken}`
            }
        });

    } catch (error) {
        logger.error('Erro ao confirmar pagamento:', error);
        res.status(500).json({ error: 'Erro ao confirmar pagamento' });
    }
};

/**
 * Simulate payment confirmation (DEV MODE ONLY)
 * This simulates what the Asaas webhook will do
 */
exports.simulatePayment = async (req, res) => {
    try {
        // Only allow in development
        if (process.env.NODE_ENV !== 'development') {
            return res.status(403).json({
                error: 'Endpoint disponível apenas em desenvolvimento'
            });
        }

        const { orderId } = req.params;

        const order = await Order.findByPk(orderId);

        if (!order) {
            return res.status(404).json({ error: 'Pedido não encontrado' });
        }

        if (order.status === 'paid') {
            return res.status(400).json({ error: 'Pedido já está pago' });
        }

        if (order.status === 'courtesy') {
            return res.status(400).json({ error: 'Pedido cortesia nao possui pagamento' });
        }

        // Simulate payment confirmation
        order.status = 'paid';
        order.paidAt = new Date();
        order.downloadToken = crypto.randomBytes(32).toString('hex');
        order.downloadExpiresAt = new Date(Date.now() + 90 * 24 * 60 * 60 * 1000);
        await order.save();

        // Send download email
        try {
            await emailService.sendDownloadEmail(order);
        } catch (emailError) {
            logger.error('Falha ao enviar email de download (simulação)', {
                orderId: order.id,
                error: emailError.message
            });
        }

        logger.info(`Pagamento simulado: ${order.id}`);

        res.json({
            success: true,
            order: {
                id: order.id,
                status: order.status,
                downloadToken: order.downloadToken,
                downloadUrl: `${process.env.FRONTEND_URL || 'http://localhost:5173'}/downloads/${order.downloadToken}`
            },
            message: 'Pagamento simulado com sucesso'
        });

    } catch (error) {
        logger.error('Erro ao simular pagamento:', error);
        res.status(500).json({ error: 'Erro ao simular pagamento' });
    }
};

/**
 * List orders by event (admin)
 */
exports.listOrdersByEvent = async (req, res) => {
    try {
        const { eventId } = req.params;

        // Organizador não deve ver detalhes de pedidos/compradores (PII) — apenas
        // agregados via /withdrawals/balance/:eventId. admin/fotografo mantidos como já eram.
        if (req.userRole === 'organizador') {
            return res.status(403).json({ error: 'Acesso negado' });
        }
        await assertEventAccess(req, await Event.findByPk(eventId), true);
        if (await hidesSales(req, eventId)) {
            return res.status(403).json({ error: 'Acesso negado' });
        }

        const orders = await Order.findAll({
            where: req.userRole === 'admin' ? {} : { status: { [Op.ne]: 'courtesy' } },
            include: [{
                model: OrderItem,
                as: 'items',
                required: true,
                include: [{
                    model: Photo,
                    as: 'photo',
                    where: { eventId },
                    required: true,
                    attributes: ['id', 'eventId']
                }]
            }],
            order: [['createdAt', 'DESC']]
        });

        const frontendUrl = process.env.FRONTEND_URL || 'https://web.snapli.com.br';

        const updatableOrders = new Set();
        if (req.userRole === 'admin' && orders.some(order => ['paid', 'completed'].includes(order.status))) {
            const { eligibility } = require('../services/order-photo-update.service');
            const [event, allItems] = await Promise.all([
                Event.findByPk(eventId),
                OrderItem.findAll({
                    where: { orderId: { [Op.in]: orders.map(order => order.id) } },
                    include: [{ model: Photo, as: 'photo', attributes: ['id', 'eventId', 'mediaType'], required: true }]
                })
            ]);
            const itemsByOrder = new Map();
            for (const item of allItems) {
                if (!itemsByOrder.has(item.orderId)) itemsByOrder.set(item.orderId, []);
                itemsByOrder.get(item.orderId).push(item);
            }
            for (const order of orders) {
                if (eligibility(order, event, itemsByOrder.get(order.id) || []).eligible) {
                    updatableOrders.add(order.id);
                }
            }
        }

        res.json({
            success: true,
            orders: orders.map(order => ({
                id: order.id,
                customerName: order.customerName,
                customerEmail: order.customerEmail,
                status: order.status,
                totalAmount: order.totalAmount,
                photoCount: order.items.length,
                paidAt: order.paidAt,
                downloadToken: order.downloadToken,
                downloadUrl: order.downloadToken
                    ? `${frontendUrl}/downloads/${order.downloadToken}`
                    : null,
                downloadExpiresAt: order.downloadExpiresAt,
                paymentId: order.paymentId,
                canUpdatePhotos: updatableOrders.has(order.id),
                createdAt: order.createdAt
            })),
            total: orders.length
        });

    } catch (error) {
        logger.error('Erro ao listar pedidos do evento:', error);
        res.status(error.statusCode || 500).json({ error: error.statusCode ? error.message : 'Erro ao listar pedidos do evento' });
    }
};

/**
 * Sync order payment status with Asaas (admin)
 */
exports.syncOrderWithAsaas = async (req, res) => {
    try {
        const { orderId } = req.params;

        const order = await Order.findByPk(orderId);

        if (!order) {
            return res.status(404).json({ error: 'Pedido não encontrado' });
        }

        if (order.status === 'courtesy') {
            return res.status(400).json({ error: 'Pedido cortesia nao possui pagamento' });
        }

        if (!order.paymentId) {
            return res.status(400).json({ error: 'Pedido sem ID de pagamento no Asaas' });
        }

        // Query Asaas
        const asaasPayment = await pixService.validatePixPayment(order.paymentId);

        const changes = [];
        const frontendUrl = process.env.FRONTEND_URL || 'https://web.snapli.com.br';

        // Check if paid in Asaas but not in system
        if (asaasPayment.paid && order.status !== 'paid' && order.status !== 'completed') {
            order.status = 'paid';
            order.paidAt = asaasPayment.paidAt || new Date();

            if (!order.downloadToken) {
                order.downloadToken = crypto.randomBytes(32).toString('hex');
            }
            if (!order.downloadExpiresAt) {
                order.downloadExpiresAt = new Date(Date.now() + 90 * 24 * 60 * 60 * 1000);
            }

            await order.save();
            changes.push('Status atualizado para pago');

            // Send download email
            try {
                await emailService.sendDownloadEmail(order);
                changes.push('Email de download enviado');
            } catch (emailError) {
                logger.error('Erro ao enviar email após sync:', emailError);
            }
        }

        res.json({
            success: true,
            order: {
                id: order.id,
                customerName: order.customerName,
                customerEmail: order.customerEmail,
                status: order.status,
                totalAmount: order.totalAmount,
                paidAt: order.paidAt,
                downloadToken: order.downloadToken,
                downloadUrl: order.downloadToken
                    ? `${frontendUrl}/downloads/${order.downloadToken}`
                    : null,
                downloadExpiresAt: order.downloadExpiresAt,
                paymentId: order.paymentId
            },
            asaasStatus: asaasPayment.status,
            changes,
            synced: changes.length > 0
        });

    } catch (error) {
        logger.error('Erro ao sincronizar com Asaas:', error);
        res.status(500).json({ error: 'Erro ao sincronizar com Asaas' });
    }
};
