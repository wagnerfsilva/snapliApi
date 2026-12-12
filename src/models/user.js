'use strict';

const bcrypt = require('bcryptjs');

module.exports = (sequelize, DataTypes) => {
    const User = sequelize.define('User', {
        id: {
            type: DataTypes.UUID,
            defaultValue: DataTypes.UUIDV4,
            primaryKey: true
        },
        email: {
            type: DataTypes.STRING,
            allowNull: false,
            unique: true,
            validate: {
                isEmail: true
            }
        },
        password: {
            type: DataTypes.STRING,
            allowNull: false
        },
        name: {
            type: DataTypes.STRING,
            allowNull: false
        },
        role: {
            type: DataTypes.ENUM('admin', 'fotografo', 'organizador', 'uploader'),
            defaultValue: 'fotografo',
            allowNull: false
        },
        isActive: {
            type: DataTypes.BOOLEAN,
            defaultValue: true
        },
        lastLogin: {
            type: DataTypes.DATE,
            allowNull: true
        },
        pixKey: {
            type: DataTypes.STRING,
            allowNull: true,
            comment: 'Chave PIX usada para pagamento dos resgates'
        }
    }, {
        tableName: 'users',
        timestamps: true,
        hooks: {
            beforeCreate: async (user) => {
                if (user.password) {
                    const salt = await bcrypt.genSalt(10);
                    user.password = await bcrypt.hash(user.password, salt);
                }
            },
            beforeUpdate: async (user) => {
                if (user.changed('password')) {
                    const salt = await bcrypt.genSalt(10);
                    user.password = await bcrypt.hash(user.password, salt);
                }
            }
        }
    });

    User.prototype.validatePassword = async function (password) {
        return await bcrypt.compare(password, this.password);
    };

    User.prototype.toJSON = function () {
        const values = { ...this.get() };
        delete values.password;
        return values;
    };

    User.associate = function (models) {
        // User can create multiple events
        User.hasMany(models.Event, {
            foreignKey: 'createdBy',
            as: 'events'
        });

        // User can have multiple orders
        User.hasMany(models.Order, {
            foreignKey: 'userId',
            as: 'orders'
        });

        // User (organizador) can be assigned to multiple events
        User.hasMany(models.Event, {
            foreignKey: 'organizerId',
            as: 'organizedEvents'
        });
        User.hasMany(models.EventPhotographer, { foreignKey: 'photographerId', as: 'photographerEvents' });

        // User (organizador) can have multiple withdrawal requests
        User.hasMany(models.WithdrawalRequest, {
            foreignKey: 'organizerId',
            as: 'withdrawalRequests'
        });
        User.hasMany(models.WithdrawalRequest, { foreignKey: 'photographerId', as: 'photographerWithdrawalRequests' });

        // User (admin) can have processed multiple withdrawal requests
        User.hasMany(models.WithdrawalRequest, {
            foreignKey: 'processedBy',
            as: 'processedWithdrawalRequests'
        });
    };

    return User;
};
