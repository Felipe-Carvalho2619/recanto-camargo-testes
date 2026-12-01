const test = require('node:test');
const assert = require('node:assert/strict');
const db = require('../config/db');
const mpService = require('../services/mercadoPagoService');
const pagamentoController = require('../controllers/pagamentoController');

function criarRes() {
    return {
        statusCode: 200,
        body: null,
        status(code) { this.statusCode = code; return this; },
        json(payload) { this.body = payload; return this; }
    };
}

test('Payment Brick: obterDadosBrick retorna valor, email, publicKey e simuladoDisponivel=false para titular', async () => {
    const origQuery = db.query;
    const origKey = process.env.MERCADO_PAGO_PUBLIC_KEY;
    process.env.MERCADO_PAGO_PUBLIC_KEY = 'APP_USR-test-public-key';
    db.query = async () => [[{
        Res_Id: 14,
        Res_ValorTotal: '980.00',
        Res_Status: 'PAGAMENTO_PENDENTE',
        Hos_Hospede_Usu_Id: 7,
        Usu_Email: 'hospede@teste.com'
    }]];

    try {
        const req = { params: { reservaId: '14' }, usuario: { id: 7, tipo: 'hospede' } };
        const res = criarRes();
        await pagamentoController.obterDadosBrick(req, res);

        assert.equal(res.statusCode, 200);
        assert.equal(res.body.reservaId, 14);
        assert.equal(res.body.valor, 980);
        assert.equal(res.body.email, 'hospede@teste.com');
        assert.equal(res.body.publicKey, 'APP_USR-test-public-key');
        assert.equal(res.body.simuladoDisponivel, false);
    } finally {
        db.query = origQuery;
        process.env.MERCADO_PAGO_PUBLIC_KEY = origKey;
    }
});

test('Payment Brick: obterDadosBrick bloqueia acesso de outro hóspede (403 IDOR)', async () => {
    const origQuery = db.query;
    db.query = async () => [[{
        Res_Id: 14,
        Res_ValorTotal: '980.00',
        Res_Status: 'PAGAMENTO_PENDENTE',
        Hos_Hospede_Usu_Id: 7,
        Usu_Email: 'hospede@teste.com'
    }]];

    try {
        const req = { params: { reservaId: '14' }, usuario: { id: 99, tipo: 'hospede' } };
        const res = criarRes();
        await pagamentoController.obterDadosBrick(req, res);
        assert.equal(res.statusCode, 403);
    } finally {
        db.query = origQuery;
    }
});

test('Payment Brick: obterDadosBrick retorna 200 com reservaStatus CONFIRMADA para redirecionar', async () => {
    const origQuery = db.query;
    db.query = async () => [[{
        Res_Id: 14,
        Res_ValorTotal: '980.00',
        Res_Status: 'CONFIRMADA',
        Hos_Hospede_Usu_Id: 7,
        Usu_Email: 'hospede@teste.com'
    }]];

    try {
        const req = { params: { reservaId: '14' }, usuario: { id: 7, tipo: 'hospede' } };
        const res = criarRes();
        await pagamentoController.obterDadosBrick(req, res);
        assert.equal(res.statusCode, 200);
        assert.equal(res.body.reservaStatus, 'CONFIRMADA');
    } finally {
        db.query = origQuery;
    }
});

test('Payment Brick: processarPagamento lê req.body.formData e retorna objeto pix estruturado', async () => {
    const origQuery = db.query;
    const origCriar = mpService.criarPagamento;
    let bodyEnviado = null;

    db.query = async () => [[{
        Res_Id: 14,
        Res_ValorTotal: '980.00',
        Res_Status: 'PAGAMENTO_PENDENTE',
        Hos_Hospede_Usu_Id: 7,
        Usu_Nome: 'Felipe',
        Usu_Email: 'felipe@teste.com'
    }]];

    // Recarrega controller com mock em mpService
    const origExport = require.cache[require.resolve('../services/mercadoPagoService')].exports.criarPagamento;
    require.cache[require.resolve('../services/mercadoPagoService')].exports.criarPagamento = async (body) => {
        bodyEnviado = body;
        return {
            id: '123456789',
            status: 'pending',
            date_of_expiration: '2026-12-01T02:00:00.000Z',
            point_of_interaction: {
                transaction_data: {
                    qr_code: '000201PIXCODE',
                    qr_code_base64: 'BASE64DATA',
                    ticket_url: 'https://mercadopago.com/pix/123'
                }
            }
        };
    };

    delete require.cache[require.resolve('../controllers/pagamentoController')];
    const controllerFresh = require('../controllers/pagamentoController');

    try {
        const req = {
            params: { reservaId: '14' },
            usuario: { id: 7, tipo: 'hospede' },
            body: {
                formData: {
                    payment_method_id: 'pix',
                    transaction_amount: 1, // tentativa de adulterar valor: deve ser ignorada!
                    payer: { email: 'pagador@teste.com' }
                }
            }
        };
        const res = criarRes();
        await controllerFresh.processarPagamento(req, res);

        assert.equal(res.statusCode, 200);
        assert.equal(bodyEnviado.transaction_amount, 980);
        assert.equal(res.body.status, 'pending');
        assert.equal(res.body.pix.qrCode, '000201PIXCODE');
        assert.equal(res.body.pix.qrCodeBase64, 'BASE64DATA');
        assert.equal(res.body.pix.ticketUrl, 'https://mercadopago.com/pix/123');
        assert.equal(res.body.pix.expiraEm, '2026-12-01T02:00:00.000Z');
    } finally {
        db.query = origQuery;
        require.cache[require.resolve('../services/mercadoPagoService')].exports.criarPagamento = origExport;
        mpService.criarPagamento = origCriar;
        delete require.cache[require.resolve('../controllers/pagamentoController')];
    }
});

test('Payment Brick: processarPagamento rejeita cartão sem token (400)', async () => {
    const origQuery = db.query;
    db.query = async () => [[{
        Res_Id: 14,
        Res_ValorTotal: '980.00',
        Res_Status: 'PAGAMENTO_PENDENTE',
        Hos_Hospede_Usu_Id: 7,
        Usu_Nome: 'Felipe',
        Usu_Email: 'felipe@teste.com'
    }]];

    try {
        const req = {
            params: { reservaId: '14' },
            usuario: { id: 7, tipo: 'hospede' },
            body: { formData: { payment_method_id: 'visa' } }
        };
        const res = criarRes();
        await pagamentoController.processarPagamento(req, res);
        assert.equal(res.statusCode, 400);
    } finally {
        db.query = origQuery;
    }
});
