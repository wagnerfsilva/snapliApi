/**
 * Concilia um pedido com uma cobrança paga no Asaas que ficou sem vínculo
 * (ex.: Pix por chave que gerou "Cobrança gerada automaticamente a partir de Pix recebido").
 *
 * Uso: node scripts/report/reconcile-order-payment.js <orderId|prefixo> <paymentId> [--apply] [--no-email]
 * Sem --apply apenas valida e mostra o que seria alterado.
 */

require('dotenv').config({ path: require('path').resolve(__dirname, '../../.env') });

const axios = require('axios');
const crypto = require('crypto');
const { Op } = require('sequelize');
const { Order, OrderItem, sequelize } = require('../../src/models');

const asaasClient = axios.create({
    baseURL: process.env.ASAAS_API_URL ||
        (process.env.ASAAS_ENVIRONMENT === 'producao' ? 'https://api.asaas.com/v3' : 'https://sandbox.asaas.com/api/v3'),
    headers: { access_token: process.env.ASAAS_API_KEY },
    timeout: 20000
});

const fail = (message) => {
    console.error(`ERRO: ${message}`);
    process.exitCode = 1;
};

async function main() {
    const [orderRef, paymentId] = process.argv.slice(2).filter(arg => !arg.startsWith('--'));
    const apply = process.argv.includes('--apply');
    const sendEmail = !process.argv.includes('--no-email');

    if (!orderRef || !paymentId) {
        return fail('Uso: reconcile-order-payment.js <orderId|prefixo> <paymentId> [--apply] [--no-email]');
    }

    await sequelize.authenticate();

    const orders = await Order.findAll({
        where: sequelize.where(sequelize.cast(sequelize.col('Order.id'), 'text'), { [Op.like]: `${orderRef}%` }),
        include: [{ model: OrderItem, as: 'items' }]
    });
    if (orders.length !== 1) return fail(`Esperado 1 pedido para "${orderRef}", encontrado ${orders.length}`);
    const order = orders[0];

    const payment = (await asaasClient.get(`/payments/${paymentId}`)).data;

    const problems = [];
    if (!['RECEIVED', 'CONFIRMED'].includes(payment.status)) problems.push(`status Asaas = ${payment.status}`);
    if (Math.abs(Number(payment.value) - Number(order.totalAmount)) > 0.01) {
        problems.push(`valor Asaas ${payment.value} != pedido ${order.totalAmount}`);
    }
    if (!(payment.description || '').includes(`#${order.id.substring(0, 8)}`)) {
        problems.push('descrição do pagamento não cita o pedido');
    }
    if (payment.externalReference && payment.externalReference !== order.id) {
        problems.push(`pagamento já vinculado a outro pedido (${payment.externalReference})`);
    }
    const linked = await Order.findOne({ where: { paymentId, id: { [Op.ne]: order.id } } });
    if (linked) problems.push(`paymentId já usado pelo pedido ${linked.id}`);

    console.log(`Pedido:    ${order.id} | ${order.customerName} <${order.customerEmail}> | R$ ${order.totalAmount} | status=${order.status} | itens=${order.items.length}`);
    console.log(`Pagamento: ${payment.id} | ${payment.status} | R$ ${payment.value} | pago em ${payment.paymentDate || payment.confirmedDate}`);
    console.log(`paymentId atual do pedido: ${order.paymentId || '(nenhum)'}`);

    if (problems.length) return fail(`validação falhou: ${problems.join('; ')}`);
    if (['paid', 'completed'].includes(order.status) && order.paidAt) {
        console.log('Pedido já está pago. Nada a fazer.');
        return;
    }
    if (!apply) {
        console.log('Validação OK. Simulação: nada gravado. Rode com --apply para conciliar.');
        return;
    }

    const originalPaymentId = order.paymentId;
    const paidDate = payment.paymentDate || payment.confirmedDate;
    order.paymentId = payment.id;
    order.paymentMethod = 'PIX';
    order.paymentLink = payment.invoiceUrl;
    order.status = 'paid';
    order.paidAt = paidDate ? new Date(`${paidDate}T12:00:00-03:00`) : new Date();
    order.downloadToken = order.downloadToken || crypto.randomBytes(32).toString('hex');
    order.downloadExpiresAt = new Date(Date.now() + 90 * 24 * 60 * 60 * 1000);
    order.notes = [order.notes, `Conciliado manualmente com ${payment.id} (Pix por chave sem txid). Cobrança original: ${originalPaymentId || 'n/d'}.`]
        .filter(Boolean).join('\n');
    await order.save();
    console.log(`Pedido ${order.id} marcado como pago. Token gerado.`);

    if (sendEmail) {
        const emailService = require('../../src/services/email.service');
        try {
            await emailService.sendDownloadEmail(order);
            console.log(`E-mail de download enviado para ${order.customerEmail}`);
        } catch (error) {
            console.error(`Pedido pago, mas o e-mail falhou: ${error.message}`);
        }
    }
    console.log(`Link: ${process.env.FRONTEND_URL || 'https://web.snapli.com.br'}/downloads/${order.downloadToken}`);
}

main()
    .catch(error => fail(error.response?.data ? JSON.stringify(error.response.data) : error.message))
    .finally(() => sequelize.close());
