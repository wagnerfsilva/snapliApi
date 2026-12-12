const { Photo, MediaFace, Event, OrderItem } = require('../models');
const { Op } = require('sequelize');
const crypto = require('crypto');
const path = require('path');
const s3Service = require('../services/s3.service');
const imageService = require('../services/image.service');
const rekognitionService = require('../services/rekognition.service');
const logger = require('../utils/logger');
const { previewUrls } = require('../services/media-preview.service');
const { assertEventAccess, hidesSales, fail } = require('../services/event-access.service');

class PhotoController {
    /**
     * Upload photos to event
     */
    async upload(req, res, next) {
        try {
            const { eventId } = req.body;
            const files = req.files;

            if (!files || files.length === 0) {
                return res.status(400).json({
                    success: false,
                    message: 'Nenhum arquivo enviado'
                });
            }

            // Verify event exists
            const event = await Event.findByPk(eventId);
            if (!event) {
                return res.status(404).json({
                    success: false,
                    message: 'Evento não encontrado'
                });
            }

            if (req.userRole === 'uploader') {
                if (event.approvalStatus !== 'approved') {
                    fail(409, 'Evento aguardando aprovação do administrador');
                }
            } else {
                await assertEventAccess(req, event, true);
            }
            if (event.archivedAt) {
                return res.status(409).json({
                    success: false,
                    message: 'Evento arquivado não aceita novos uploads'
                });
            }

            const uploadResults = [];
            const errors = [];

            // Process each file
            for (const file of files) {
                try {
                    // Generate hash-based filename preserving only the extension
                    const ext = path.extname(file.originalname).toLowerCase();
                    const hash = crypto.randomBytes(16).toString('hex');
                    const hashedFilename = `${hash}${ext}`;

                    // Get image metadata
                    const metadata = await imageService.getMetadata(file.buffer);

                    // Upload original to Bucket A — Lambda trigger handles watermark + Rekognition
                    const originalKey = await s3Service.uploadOriginal(
                        file.buffer,
                        hashedFilename,
                        file.mimetype,
                        eventId
                    );

                    // Create photo record — watermarkedKey will be set by Lambda callback
                    const photo = await Photo.create({
                        eventId,
                        originalFilename: hashedFilename,
                        originalKey,
                        width: metadata.width,
                        height: metadata.height,
                        fileSize: file.size,
                        mimeType: file.mimetype,
                        metadata: metadata,
                        processingStatus: 'pending',
                        uploadedBy: req.userId
                    });

                    uploadResults.push({
                        id: photo.id,
                        filename: hashedFilename,
                        status: 'success'
                    });

                } catch (error) {
                    logger.error(`Erro ao processar arquivo ${file.originalname}:`, error);
                    errors.push({
                        filename: file.originalname,
                        error: error.message
                    });
                }
            }

            // Update event photo count
            await event.increment('photoCount', { by: uploadResults.length });

            logger.info(`Upload concluído: ${uploadResults.length} fotos para evento ${eventId}`);

            res.status(201).json({
                success: true,
                message: `${uploadResults.length} foto(s) enviada(s) com sucesso`,
                data: {
                    uploaded: uploadResults,
                    errors: errors.length > 0 ? errors : undefined
                }
            });
        } catch (error) {
            next(error);
        }
    }

    /**
     * Get photos from event
     */
    async getByEvent(req, res, next) {
        try {
            const { eventId } = req.params;
            const {
                page = 1,
                limit = 50,
                processingStatus
            } = req.query;

            const safePage  = Math.max(parseInt(page)  || 1,  1);
            const safeLimit = Math.min(Math.max(parseInt(limit) || 50, 1), 100);
            const offset = (safePage - 1) * safeLimit;

            const where = { eventId };
            if (processingStatus) {
                where.processingStatus = processingStatus;
            }

            // Media was removed from S3 when the event was archived
            const event = await Event.findByPk(eventId);
            await assertEventAccess(req, event, true);
            if (event.archivedAt) {
                return res.json({
                    success: true,
                    data: {
                        photos: [],
                        archived: true,
                        pagination: { total: 0, page: safePage, limit: safeLimit, totalPages: 0 }
                    }
                });
            }

            const { count, rows: photos } = await Photo.findAndCountAll({
                where,
                limit: safeLimit,
                offset,
                order: [['createdAt', 'DESC']],
                attributes: { exclude: ['faceData'] } // Exclude large JSONB field
            });

            // Add presigned URLs for watermarked images
            const photosWithUrls = await Promise.all(photos.map(async (photo) => {
                const data = photo.toJSON();
                return {
                    ...data,
                    ...(await previewUrls(photo, { includeVideoPreview: true }))
                };
            }));

            res.json({
                success: true,
                data: {
                    photos: photosWithUrls,
                    pagination: {
                        total: count,
                        page: safePage,
                        limit: safeLimit,
                        totalPages: Math.ceil(count / safeLimit)
                    }
                }
            });
        } catch (error) {
            next(error);
        }
    }

    /**
     * Get photo by ID
     */
    async getById(req, res, next) {
        try {
            const { id } = req.params;

            const photo = await Photo.findByPk(id, {
                include: [
                    {
                        model: Event,
                        as: 'event',
                        attributes: ['id', 'name', 'date', 'createdBy', 'organizerId', 'approvalStatus']
                    }
                ]
            });

            if (!photo) {
                return res.status(404).json({
                    success: false,
                    message: 'Foto não encontrada'
                });
            }

            await assertEventAccess(req, photo.event, true);
            const photoData = {
                ...photo.toJSON(),
                ...(await previewUrls(photo, { includeVideoPreview: true }))
            };

            res.json({
                success: true,
                data: { photo: photoData }
            });
        } catch (error) {
            next(error);
        }
    }

    /**
     * Delete photo
     */
    async delete(req, res, next) {
        try {
            const { id } = req.params;

            const photo = await Photo.findByPk(id);

            if (!photo) {
                return res.status(404).json({
                    success: false,
                    message: 'Foto não encontrada'
                });
            }

            const event = await Event.findByPk(photo.eventId);
            await assertEventAccess(req, event, true);
            // Check if photo has been sold
            if (photo.mediaType === 'video') {
                if (['processing', 'pending'].includes(photo.processingStatus)) {
                    return res.status(409).json({ success: false, message: 'Aguarde o processamento ou cancele o upload aberto' });
                }
            }
            const salesCount = await OrderItem.count({ where: { photoId: id } });
            if (salesCount > 0) {
                const salesHidden = await hidesSales(req, event.id);
                return res.status(409).json({
                    success: false,
                    message: salesHidden
                        ? 'Esta foto não pode ser excluída'
                        : `Esta foto não pode ser excluída pois possui ${salesCount} venda(s) associada(s)`
                });
            }

            if (photo.mediaType === 'video') {
                const faces = await MediaFace.findAll({ where: { photoId: id }, attributes: ['faceId'] });
                try {
                    for (let offset = 0; offset < faces.length; offset += 1000) {
                        await rekognitionService.deleteFaces(faces.slice(offset, offset + 1000).map(face => face.faceId));
                    }
                } catch (error) {
                    return res.status(503).json({ success: false, message: 'AWS nao permitiu remover os rostos; o video foi preservado' });
                }
                await s3Service.deleteFile(photo.originalKey, 'original');
                if (photo.previewKey) await s3Service.deleteFile(photo.previewKey, 'watermarked');
                if (photo.thumbnailKey) await s3Service.deleteFile(photo.thumbnailKey, 'watermarked');
                await photo.destroy();
                if (photo.processingStatus === 'completed') await Event.decrement('videoCount', { where: { id: photo.eventId } });
                return res.json({ success: true, message: 'Video excluido' });
            }

            // Delete from S3
            try {
                await s3Service.deleteFile(photo.originalKey, 'original');
                await s3Service.deleteFile(photo.watermarkedKey, 'watermarked');
                if (photo.thumbnailKey) {
                    await s3Service.deleteFile(photo.thumbnailKey, 'watermarked');
                }
            } catch (s3Error) {
                logger.error('Erro ao deletar arquivos do S3:', s3Error);
            }

            // Delete from Rekognition
            if (photo.rekognitionFaceId) {
                try {
                    await rekognitionService.deleteFaces([photo.rekognitionFaceId]);
                } catch (rekError) {
                    logger.error('Erro ao deletar face do Rekognition:', rekError);
                }
            }

            // Delete from database
            await photo.destroy();

            // Update event photo count
            await Event.decrement('photoCount', { where: { id: photo.eventId } });

            logger.info(`Foto deletada: ${id}`);

            res.json({
                success: true,
                message: 'Foto excluída com sucesso'
            });
        } catch (error) {
            next(error);
        }
    }

    /**
     * Get download URL for original photo (admin only, or after purchase)
     */
    async getDownloadUrl(req, res, next) {
        try {
            const { id } = req.params;

            const photo = await Photo.findByPk(id);

            if (!photo) {
                return res.status(404).json({
                    success: false,
                    message: 'Foto não encontrada'
                });
            }

            await assertEventAccess(req, await Event.findByPk(photo.eventId), true);
            // Generate pre-signed URL (valid for 1 hour)
            const downloadUrl = await s3Service.generatePresignedUrl(
                photo.originalKey,
                'original',
                3600
            );

            res.json({
                success: true,
                data: {
                    downloadUrl,
                    expiresIn: 3600,
                    filename: photo.originalFilename
                }
            });
        } catch (error) {
            next(error);
        }
    }

    /**
     * Get event photos for authenticated users (watermarked only)
     * Returns only watermarked/thumbnail URLs - never original
     */
    async getEventPhotosPublic(req, res, next) {
        try {
            const { eventId } = req.params;
            const {
                page = 1,
                limit = 50
            } = req.query;

            const safePage  = Math.max(parseInt(page)  || 1,  1);
            const safeLimit = Math.min(Math.max(parseInt(limit) || 50, 1), 100);
            const offset = (safePage - 1) * safeLimit;

            // Verify event exists and is active
            const event = await Event.findByPk(eventId);
            if (!event) {
                return res.status(404).json({
                    success: false,
                    message: 'Evento não encontrado'
                });
            }

            await assertEventAccess(req, event, true);

            if (event.archivedAt) {
                return res.json({
                    success: true,
                    data: {
                        event: { id: event.id, name: event.name, date: event.date, location: event.location, archivedAt: event.archivedAt },
                        photos: [],
                        pagination: { total: 0, page: safePage, limit: safeLimit, totalPages: 0 }
                    }
                });
            }

            if (!event.isActive && req.userRole !== 'admin') {
                return res.status(403).json({
                    success: false,
                    message: 'Evento não está ativo'
                });
            }


            const { count, rows: photos } = await Photo.findAndCountAll({
                where: {
                    eventId,
                    [Op.or]: [{ processingStatus: 'completed' }, { mediaType: 'video', uploadStatus: 'completed' }]
                },
                limit: safeLimit,
                offset,
                order: [['createdAt', 'DESC']],
                attributes: ['id', 'eventId', 'mediaType', 'previewKey', 'durationMs', 'watermarkedKey', 'thumbnailKey', 'originalFilename', 'width', 'height', 'faceCount', 'processingStatus', 'processingError', 'createdAt']
            });

            // Return ONLY watermarked and thumbnail presigned URLs
            const photosWithUrls = await Promise.all(photos.map(async (photo) => ({
                id: photo.id,
                eventId: photo.eventId,
                width: photo.width,
                height: photo.height,
                faceCount: photo.faceCount,
                createdAt: photo.createdAt,
                originalFilename: photo.originalFilename,
                processingStatus: photo.processingStatus,
                processingError: photo.processingError,
                ...(await previewUrls(photo, { includeVideoPreview: true }))
            })));

            res.json({
                success: true,
                data: {
                    event: {
                        id: event.id,
                        name: event.name,
                        date: event.date,
                        location: event.location
                    },
                    photos: photosWithUrls,
                    pagination: {
                        total: count,
                        page: safePage,
                        limit: safeLimit,
                        totalPages: Math.ceil(count / safeLimit)
                    }
                }
            });
        } catch (error) {
            next(error);
        }
    }

    /**
     * Retry failed processing
     */
    async retryProcessing(req, res, next) {
        try {
            const { id } = req.params;

            const photo = await Photo.findByPk(id);

            if (!photo) {
                return res.status(404).json({
                    success: false,
                    message: 'Foto não encontrada'
                });
            }

            await assertEventAccess(req, await Event.findByPk(photo.eventId), true);
            if (photo.mediaType === 'video') {
                if (photo.processingStatus !== 'failed' || photo.uploadStatus !== 'completed') {
                    return res.status(409).json({ success: false, message: 'Somente videos enviados com falha podem ser reprocessados' });
                }
                const [count] = await Photo.update({ processingStatus: 'pending', processingError: null, processingOwner: null, processingHeartbeatAt: null, processingAttempts: 0 }, {
                    where: { id: photo.id, processingStatus: 'failed', uploadStatus: 'completed' }
                });
                if (!count) return res.status(409).json({ success: false, message: 'Reprocessamento ja iniciado' });
                try {
                    await require('../services/video-lambda.service').retry(photo);
                } catch (error) {
                    await Photo.update({ processingStatus: 'failed', processingError: 'Falha ao acionar Lambda de video' }, { where: { id: photo.id, processingStatus: 'pending' } });
                    throw error;
                }
                return res.json({ success: true, message: 'Lambda de video acionada para reprocessamento' });
            }

            if (!['failed', 'processing', 'pending'].includes(photo.processingStatus)) {
                return res.status(400).json({
                    success: false,
                    message: 'Foto não está com status de falha ou travada'
                });
            }

            // Get original image from S3
            const imageBuffer = await s3Service.getFile(photo.originalKey, 'original');

            // Retry processing
            await photo.update({
                processingStatus: 'pending',
                processingError: null
            });

            PhotoController.processFacialRecognition(photo.id, imageBuffer).catch(err => {
                logger.error(`Erro ao reprocessar foto ${photo.id}:`, err);
            });

            res.json({
                success: true,
                message: 'Reprocessamento iniciado'
            });
        } catch (error) {
            next(error);
        }
    }

    /**
     * Lambda callback — called by the Lambda function after processing.
     * Authenticates via x-lambda-secret header and updates the photo record
     * by looking up the originalKey sent in the payload.
     */
    async lambdaCallback(req, res, next) {
        try {
            const secret = req.headers['x-lambda-secret'];
            const expected = process.env.LAMBDA_INTERNAL_SECRET || '';
            const secretOk = secret &&
                secret.length === expected.length &&
                require('crypto').timingSafeEqual(Buffer.from(secret), Buffer.from(expected));
            if (!secretOk) {
                return res.status(401).json({ success: false, message: 'Unauthorized' });
            }

            const {
                originalKey,
                watermarkedKey,
                faceCount,
                faceData,
                rekognitionFaceId,
                processingStatus,
                processingError
            } = req.body;

            if (!originalKey || !processingStatus) {
                return res.status(400).json({ success: false, message: 'originalKey e processingStatus são obrigatórios' });
            }

            const photo = await Photo.findOne({ where: { originalKey } });
            if (!photo) {
                logger.warn(`Lambda callback: foto não encontrada para originalKey=${originalKey}`);
                return res.status(404).json({ success: false, message: 'Foto não encontrada' });
            }

            const updateData = { processingStatus };

            if (processingStatus === 'completed') {
                if (watermarkedKey) updateData.watermarkedKey = watermarkedKey;
                if (faceCount !== undefined) updateData.faceCount = faceCount;
                if (faceData) updateData.faceData = faceData;
                if (rekognitionFaceId) updateData.rekognitionFaceId = rekognitionFaceId;
            }

            if (processingError) updateData.processingError = processingError;

            await photo.update(updateData);

            logger.info(`Lambda callback: foto ${photo.id} atualizada → ${processingStatus} (faceCount=${faceCount ?? '—'})`);

            res.json({ success: true, photoId: photo.id });
        } catch (error) {
            next(error);
        }
    }
}

module.exports = new PhotoController();
