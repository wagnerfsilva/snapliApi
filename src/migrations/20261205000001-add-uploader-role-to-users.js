'use strict';

module.exports = {
    async up(queryInterface) {
        await queryInterface.sequelize.query(
            `ALTER TYPE "enum_users_role" ADD VALUE IF NOT EXISTS 'uploader';`
        );
    },

    async down() {
        throw new Error('Remover o perfil uploader exige migrar as contas e recriar o ENUM; reversão automática não permitida');
    }
};
