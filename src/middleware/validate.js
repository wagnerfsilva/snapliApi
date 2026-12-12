const { validationResult } = require('express-validator');

/**
 * Middleware to validate request using express-validator
 */
const validate = (req, res, next) => {
    const errors = validationResult(req);

    if (!errors.isEmpty()) {
        return res.status(400).json({
            success: false,
            message: 'Erro de validação',
            errors: errors.array().map(err => ({
                field: err.path,
                message: err.msg,
                value: /password/i.test(err.path) ? undefined : err.value
            }))
        });
    }

    next();
};

module.exports = validate;
