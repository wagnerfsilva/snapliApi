'use strict';

module.exports = (sequelize, DataTypes) => {
    const EventPhotographer = sequelize.define('EventPhotographer', {
        id: {
            type: DataTypes.UUID,
            defaultValue: DataTypes.UUIDV4,
            primaryKey: true
        },
        eventId: {
            type: DataTypes.UUID,
            allowNull: false,
            references: { model: 'events', key: 'id' }
        },
        photographerId: {
            type: DataTypes.UUID,
            allowNull: false,
            references: { model: 'users', key: 'id' }
        },
        commissionType: {
            type: DataTypes.STRING(10),
            allowNull: false,
            defaultValue: 'percentage',
            validate: { isIn: [['percentage', 'fixed']] }
        },
        commissionPercentage: {
            type: DataTypes.DECIMAL(5, 2),
            allowNull: true,
            validate: { min: 0, max: 100 }
        },
        fixedAmount: {
            type: DataTypes.DECIMAL(10, 2),
            allowNull: true,
            validate: { min: 0.01 }
        }
    }, {
        tableName: 'event_photographers',
        timestamps: true,
        indexes: [
            { unique: true, fields: ['eventId', 'photographerId'] },
            { fields: ['photographerId'] }
        ]
    });

    EventPhotographer.associate = function (models) {
        EventPhotographer.belongsTo(models.Event, { foreignKey: 'eventId', as: 'event' });
        EventPhotographer.belongsTo(models.User, { foreignKey: 'photographerId', as: 'photographer' });
    };

    return EventPhotographer;
};
