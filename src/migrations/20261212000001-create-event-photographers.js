'use strict';

module.exports = {
    async up(queryInterface, Sequelize) {
        await queryInterface.sequelize.transaction(async transaction => {
            const options = { transaction };
            await queryInterface.createTable('event_photographers', {
                id: { type: Sequelize.UUID, defaultValue: Sequelize.UUIDV4, primaryKey: true },
                eventId: {
                    type: Sequelize.UUID, allowNull: false, references: { model: 'events', key: 'id' },
                    onUpdate: 'CASCADE', onDelete: 'CASCADE'
                },
                photographerId: {
                    type: Sequelize.UUID, allowNull: false, references: { model: 'users', key: 'id' },
                    onUpdate: 'CASCADE', onDelete: 'RESTRICT'
                },
                commissionType: { type: Sequelize.STRING(10), allowNull: false, defaultValue: 'percentage' },
                commissionPercentage: { type: Sequelize.DECIMAL(5, 2), allowNull: true },
                fixedAmount: { type: Sequelize.DECIMAL(10, 2), allowNull: true },
                createdAt: { type: Sequelize.DATE, allowNull: false, defaultValue: Sequelize.literal('CURRENT_TIMESTAMP') },
                updatedAt: { type: Sequelize.DATE, allowNull: false, defaultValue: Sequelize.literal('CURRENT_TIMESTAMP') }
            }, options);
            await queryInterface.addIndex('event_photographers', ['eventId', 'photographerId'], { ...options, unique: true });
            await queryInterface.addIndex('event_photographers', ['photographerId'], options);
            await queryInterface.sequelize.query(`
                ALTER TABLE event_photographers ADD CONSTRAINT event_photographer_commission CHECK (
                    ("commissionType" = 'percentage' AND "commissionPercentage" IS NOT NULL
                        AND "commissionPercentage" BETWEEN 0 AND 100 AND "fixedAmount" IS NULL)
                    OR ("commissionType" = 'fixed' AND "fixedAmount" IS NOT NULL
                        AND "fixedAmount" > 0 AND "commissionPercentage" IS NULL)
                )
            `, options);
            // Legacy single-photographer columns on events are kept, unused, so the previous release keeps working during deploy.
            await queryInterface.sequelize.query(`
                INSERT INTO event_photographers ("id", "eventId", "photographerId", "commissionType", "commissionPercentage")
                SELECT gen_random_uuid(), id, "photographerId", 'percentage', COALESCE("photographerCommissionPercentage", 0)
                FROM events WHERE "photographerId" IS NOT NULL
            `, options);
            await queryInterface.sequelize.query('ALTER TABLE event_photographers ENABLE ROW LEVEL SECURITY;', options);
            await queryInterface.sequelize.query('ALTER TABLE event_photographers FORCE ROW LEVEL SECURITY;', options);
            await queryInterface.sequelize.query(`
                CREATE POLICY "block_public_access" ON event_photographers
                AS RESTRICTIVE FOR ALL USING (false) WITH CHECK (false);
            `, options);
        });
    },

    async down(queryInterface) {
        await queryInterface.sequelize.transaction(async transaction => {
            const [rows] = await queryInterface.sequelize.query(
                `SELECT 1 FROM event_photographers WHERE "commissionType" = 'fixed'
                 OR "eventId" IN (SELECT "eventId" FROM event_photographers GROUP BY "eventId" HAVING COUNT(*) > 1) LIMIT 1`,
                { transaction }
            );
            if (rows.length) {
                throw new Error('Existem eventos com varios fotografos ou valor fixo. Resolva antes de reverter esta migracao.');
            }
            await queryInterface.sequelize.query(`
                UPDATE events e SET "photographerId" = ep."photographerId",
                    "photographerCommissionPercentage" = ep."commissionPercentage"
                FROM event_photographers ep WHERE ep."eventId" = e.id
            `, { transaction });
            await queryInterface.dropTable('event_photographers', { transaction });
        });
    }
};
