const crypto = require('crypto');
const db = require('../config/db');
const { criarPreferenciaPagamento, consultarPagamento, buscarPagamentoPorReserva, extrairReservaIdDeReferencia, formatarReferenciaExterna, criarPagamento } = require('../services/mercadoPagoService');

function verificarAssinaturaWebhook(req, secret) {
    const xSig = req.headers['x-signature'];
    const xReqId = req.headers['x-request-id'];
    const dataId = req.query?.['data.id'] || req.query?.id || req.body?.data?.id || '';
    if (!xSig || !xReqId || !dataId) return false;

    const partes = Object.fromEntries(
        String(xSig).split(',').map(p => p.trim().split('=').map(s => s.trim()))
    );
    if (!partes.ts || !partes.v1) return false;

    const manifest = `id:${String(dataId).toLowerCase()};request-id:${xReqId};ts:${partes.ts};`;
    const esperado = crypto.createHmac('sha256', secret).update(manifest).digest('hex');
    const bufEsp = Buffer.from(esperado, 'hex');
    const bufRec = Buffer.from(partes.v1, 'hex');
    if (bufEsp.length !== bufRec.length) return false;
    return crypto.timingSafeEqual(bufEsp, bufRec);
}

/**
 * Helper atômico para efetivar a aprovação de pagamento de uma reserva no banco
 */
async function efetivarAprovacaoPagamento(reservaId, transacaoId, metodo = 'PIX', app = null, valorPago = null, moeda = null) {
    let metodoBanco = 'PIX';
    const m = String(metodo).toLowerCase();
    if (m.includes('card') || m.includes('credit') || m.includes('master') || m.includes('visa')) {
        metodoBanco = 'CARTAO_CREDITO';
    } else if (m.includes('bol')) {
        metodoBanco = 'BOLETO';
    }

    const conexao = await db.getConnection();
    let dadosReservaNotificar = null;

    try {
        await conexao.beginTransaction();

        const [reservaAtual] = await conexao.query(
            `SELECT r.Res_Status, r.Hos_Hospede_Usu_Id, r.Res_ValorTotal,
                    u.Usu_Nome AS hospedeNome,
                    u.Usu_Email AS hospedeEmail,
                    i.Pro_Proprietario_Usu_Id,
                    prop.Usu_Email AS proprietarioEmail
             FROM res_reserva r
             LEFT JOIN usu_usuario u ON u.Usu_Id = r.Hos_Hospede_Usu_Id
             LEFT JOIN imo_imovel i ON i.Imo_Id = r.Imo_Id
             LEFT JOIN usu_usuario prop ON prop.Usu_Id = i.Pro_Proprietario_Usu_Id
             WHERE r.Res_Id = ? FOR UPDATE`,
            [reservaId]
        );

        if (reservaAtual.length === 0) {
            await conexao.rollback();
            return { confirmada: false, motivo: 'RESERVA_NAO_ENCONTRADA' };
        }

        const dadosReserva = reservaAtual[0];
        if (dadosReserva.Res_Status === 'CONFIRMADA') {
            await conexao.commit();
            return { confirmada: true, motivo: 'RESERVA_JA_CONFIRMADA' };
        }
        if (dadosReserva.Res_Status !== 'PAGAMENTO_PENDENTE') {
            console.warn(`[PAGAMENTO IGNORADO] Reserva #${reservaId} está em status ${dadosReserva.Res_Status}, não pode ser confirmada.`);
            await conexao.rollback();
            return { confirmada: false, motivo: 'STATUS_RESERVA_INVALIDO' };
        }

        if (moeda !== 'BRL') {
            console.warn(`[MOEDA INVÁLIDA] Reserva #${reservaId}: moeda=${moeda}`);
            await conexao.rollback();
            return { confirmada: false, motivo: 'MOEDA_INVALIDA_OU_AUSENTE' };
        }

        const valorAusente = valorPago === null || valorPago === undefined || valorPago === '';
        const centavosPagos = Math.round(Number(valorPago) * 100);
        const centavosEsperados = Math.round(Number(dadosReserva.Res_ValorTotal) * 100);
        if (valorAusente || !Number.isFinite(centavosPagos) || !Number.isFinite(centavosEsperados)) {
            console.warn(`[VALOR INVÁLIDO] Reserva #${reservaId}: esperado=${centavosEsperados}c, pago=${centavosPagos}c`);
            await conexao.rollback();
            return { confirmada: false, motivo: 'VALOR_PAGO_AUSENTE_OU_INVALIDO' };
        }
        if (centavosPagos !== centavosEsperados) {
            console.warn(`[DIVERGÊNCIA DE VALOR] Reserva #${reservaId}: esperado=${centavosEsperados}c, pago=${centavosPagos}c`);
            await conexao.rollback();
            return { confirmada: false, motivo: 'VALOR_PAGO_DIVERGENTE' };
        }

        const valorGravar = Number(valorPago);

        const [pagamentos] = await conexao.query(
            `SELECT Pag_Id FROM pag_pagamento WHERE Res_Id = ? FOR UPDATE`,
            [reservaId]
        );

        if (pagamentos.length === 0) {
            await conexao.query(
                `INSERT INTO pag_pagamento
                 (Res_Id, Pag_Metodo, Pag_Status, Pag_Valor, Pag_DataHora, Pag_TransacaoId)
                 VALUES (?, ?, 'APROVADO', ?, NOW(), ?)`,
                [reservaId, metodoBanco, valorGravar, String(transacaoId)]
            );
        } else {
            await conexao.query(
                `UPDATE pag_pagamento
                 SET Pag_Status = 'APROVADO', Pag_Metodo = ?, Pag_Valor = ?, Pag_TransacaoId = ?, Pag_DataHora = NOW()
                 WHERE Res_Id = ?`,
                [metodoBanco, valorGravar, String(transacaoId), reservaId]
            );
        }

        const [resUpd] = await conexao.query(
            `UPDATE res_reserva SET Res_Status = 'CONFIRMADA' WHERE Res_Id = ? AND Res_Status = 'PAGAMENTO_PENDENTE'`,
            [reservaId]
        );

        if (resUpd.affectedRows !== 1) {
            await conexao.rollback();
            return { confirmada: false, motivo: 'ATUALIZACAO_RESERVA_NAO_APLICADA' };
        }

        await conexao.query(
            `INSERT INTO his_historicoreservastatus
             (Res_Id, His_DataAlteracao, His_StatusAnterior, His_StatusAtual, His_Motivo)
             VALUES (?, NOW(), 'PAGAMENTO_PENDENTE', 'CONFIRMADA', 'Pagamento aprovado via Mercado Pago')`,
            [reservaId]
        );
        dadosReservaNotificar = dadosReserva;

        await conexao.commit();
    } catch (err) {
        await conexao.rollback().catch(() => {});
        throw err;
    } finally {
        conexao.release();
    }

    if (dadosReservaNotificar && app) {
        const dadosReserva = dadosReservaNotificar;
        const notificacoes = app.get('notificacoes');
        const emailService = app.get('emailService');
        const valorFormatado = Number(dadosReserva.Res_ValorTotal || 0).toLocaleString('pt-BR', { style: 'currency', currency: 'BRL' });
        const nomeHospede = dadosReserva.hospedeNome || 'Hóspede';

            const tituloHospede = 'Pagamento Confirmado — Reserva Garantida!';
            const msgHospede = `O pagamento da sua reserva #${reservaId} (${valorFormatado}) foi aprovado com sucesso via Mercado Pago. Sua estadia está confirmada!`;

            const tituloProprietario = 'Pagamento Recebido — Reserva Confirmada!';
            const msgProprietario = `O hóspede ${nomeHospede} efetuou o pagamento da reserva #${reservaId} (${valorFormatado}) via Mercado Pago. A reserva está confirmada!`;

            if (notificacoes) {
                // 1. Notifica o Hóspede
                await notificacoes.criarNotificacao(
                    dadosReserva.Hos_Hospede_Usu_Id,
                    'Pagamento Confirmado!',
                    msgHospede,
                    'SUCESSO',
                    'bi-check-circle'
                );

                // 2. Notifica o Proprietário
                if (dadosReserva.Pro_Proprietario_Usu_Id) {
                    await notificacoes.criarNotificacao(
                        dadosReserva.Pro_Proprietario_Usu_Id,
                        'Pagamento Recebido!',
                        msgProprietario,
                        'SUCESSO',
                        'bi-check-circle'
                    );
                }
            }

            if (emailService) {
                const { enviarEmail, criarHtmlEmail } = emailService;
                const fallbackEmail = (process.env.TWO_FACTOR_FALLBACK_EMAIL || '').trim();
                const enviarComFallback = async (destinatario, assunto, html, chave) => {
                    const resEnvio = await enviarEmail(destinatario, assunto, html, chave);
                    if (!resEnvio?.enviado && fallbackEmail && fallbackEmail.toLowerCase() !== String(destinatario || '').toLowerCase()) {
                        await enviarEmail(fallbackEmail, `[${destinatario}] ${assunto}`, html, `${chave}/fb`);
                    }
                };
                void Promise.resolve().then(async () => {
                    if (dadosReserva.hospedeEmail) {
                        await enviarComFallback(
                            dadosReserva.hospedeEmail,
                            tituloHospede,
                            criarHtmlEmail(tituloHospede, msgHospede),
                            `reserva/${reservaId}/pagamento_confirmado/hospede`
                        );
                    }
                    if (dadosReserva.proprietarioEmail) {
                        await enviarComFallback(
                            dadosReserva.proprietarioEmail,
                            tituloProprietario,
                            criarHtmlEmail(tituloProprietario, msgProprietario),
                            `reserva/${reservaId}/pagamento_confirmado/proprietario`
                        );
                    }
                }).catch(errEmail => console.error('Falha ao processar emails de confirmação de pagamento:', errEmail));
            }
        }

    return { confirmada: true, motivo: 'PAGAMENTO_CONFIRMADO' };
}

/**
 * Cria ou recupera a preferência do Mercado Pago para uma reserva
 * POST /api/pagamentos/criar-preferencia/:reservaId
 */
exports.criarPreferencia = async (req, res) => {
    try {
        const { reservaId } = req.params;
        const usuarioId = req.usuario.id;

        if (!reservaId || isNaN(Number(reservaId))) {
            return res.status(400).json({ error: 'Identificador de reserva inválido.' });
        }

        // 1. Busca a reserva e valida titularidade (Prevenção IDOR)
        const [reservas] = await db.query(
            `SELECT r.Res_Id, r.Res_ValorTotal, r.Res_Status, r.Hos_Hospede_Usu_Id,
                    u.Usu_Nome, u.Usu_Email
             FROM res_reserva r
             INNER JOIN usu_usuario u ON u.Usu_Id = r.Hos_Hospede_Usu_Id
             WHERE r.Res_Id = ?`,
            [reservaId]
        );

        if (reservas.length === 0) {
            return res.status(404).json({ error: 'Reserva não encontrada.' });
        }

        const reserva = reservas[0];

        // Apenas o próprio hóspede titular ou proprietário pode gerar o pagamento
        if (reserva.Hos_Hospede_Usu_Id !== usuarioId && req.usuario.tipo !== 'proprietario') {
            return res.status(403).json({ error: 'Acesso negado: você não tem permissão para esta reserva.' });
        }

        if (reserva.Res_Status !== 'PAGAMENTO_PENDENTE') {
            return res.status(400).json({ error: `Esta reserva encontra-se ${reserva.Res_Status.toLowerCase()} e não pode receber pagamentos.` });
        }

        // 2. Verifica se já existe um pagamento aprovado para esta reserva
        const [pagamentosExistentes] = await db.query(
            `SELECT * FROM pag_pagamento WHERE Res_Id = ? ORDER BY Pag_Id DESC LIMIT 1`,
            [reservaId]
        );

        if (pagamentosExistentes.length > 0 && pagamentosExistentes[0].Pag_Status === 'APROVADO') {
            return res.status(400).json({ error: 'Esta reserva já possui um pagamento aprovado.' });
        }

        // 3. Cria a preferência no Mercado Pago
        const dadosPreferencia = await criarPreferenciaPagamento(reserva, {
            Usu_Nome: reserva.Usu_Nome,
            Usu_Email: reserva.Usu_Email
        });

        // 4. Salva ou atualiza os dados na tabela pag_pagamento
        if (pagamentosExistentes.length > 0 && pagamentosExistentes[0].Pag_Status === 'PENDENTE') {
            await db.query(
                `UPDATE pag_pagamento 
                 SET Pag_PreferenciaId = ?, Pag_LinkPagamento = ?, Pag_Valor = ?, Pag_DataHora = NOW()
                 WHERE Pag_Id = ?`,
                [dadosPreferencia.preferenceId, dadosPreferencia.initPoint, reserva.Res_ValorTotal, pagamentosExistentes[0].Pag_Id]
            );
        } else {
            await db.query(
                `INSERT INTO pag_pagamento 
                 (Res_Id, Pag_Metodo, Pag_Status, Pag_Valor, Pag_DataHora, Pag_PreferenciaId, Pag_LinkPagamento)
                 VALUES (?, 'PIX', 'PENDENTE', ?, NOW(), ?, ?)`,
                [reservaId, reserva.Res_ValorTotal, dadosPreferencia.preferenceId, dadosPreferencia.initPoint]
            );
        }

        return res.status(200).json({
            message: 'Preferência de pagamento criada com sucesso!',
            reservaId: Number(reservaId),
            valor: Number(reserva.Res_ValorTotal),
            preferenceId: dadosPreferencia.preferenceId,
            initPoint: dadosPreferencia.initPoint,
            sandboxInitPoint: dadosPreferencia.sandboxInitPoint,
            publicKey: process.env.MERCADO_PAGO_PUBLIC_KEY || ''
        });
    } catch (error) {
        console.error('Erro ao criar preferência no Mercado Pago:', error);
        const status = error.status && error.status < 500 ? error.status : 500;
        return res.status(status).json({
            error: status < 500 ? error.message : 'Erro interno ao processar gateway de pagamento.'
        });
    }
};

/**
 * Consulta o status de pagamento de uma reserva
 * GET /api/pagamentos/status/:reservaId
 */
exports.consultarStatus = async (req, res) => {
    try {
        const { reservaId } = req.params;
        const usuarioId = req.usuario.id;

        const [reservas] = await db.query(
            `SELECT Hos_Hospede_Usu_Id, Res_Status, Res_ValorTotal FROM res_reserva WHERE Res_Id = ?`,
            [reservaId]
        );

        if (reservas.length === 0) {
            return res.status(404).json({ error: 'Reserva não encontrada.' });
        }

        if (reservas[0].Hos_Hospede_Usu_Id !== usuarioId && req.usuario.tipo !== 'proprietario') {
            return res.status(403).json({ error: 'Acesso negado.' });
        }

        let reservaStatus = reservas[0].Res_Status;

        // Se ainda não estiver confirmada, verifica ativamente na API do Mercado Pago
        if (reservaStatus === 'PAGAMENTO_PENDENTE' && process.env.NODE_ENV !== 'test') {
            const pagamentoMP = await buscarPagamentoPorReserva(reservaId);
            if (pagamentoMP && pagamentoMP.status === 'approved') {
                const resultado = await efetivarAprovacaoPagamento(
                    reservaId,
                    pagamentoMP.id,
                    pagamentoMP.payment_method_id || 'CARTAO_CREDITO',
                    req.app,
                    pagamentoMP.transaction_amount,
                    pagamentoMP.currency_id
                );
                if (resultado.confirmada) reservaStatus = 'CONFIRMADA';
            }
        }

        const [pagamentos] = await db.query(
            `SELECT Pag_Id, Res_Id, Pag_Metodo, Pag_Status, Pag_Valor, Pag_DataHora, Pag_PreferenciaId, Pag_LinkPagamento, Pag_TransacaoId
             FROM pag_pagamento WHERE Res_Id = ? ORDER BY Pag_Id DESC LIMIT 1`,
            [reservaId]
        );

        if (pagamentos.length === 0) {
            return res.status(200).json({
                temPagamento: false,
                status: 'NAO_INICIADO',
                reservaStatus
            });
        }

        return res.status(200).json({
            temPagamento: true,
            pagamento: pagamentos[0],
            reservaStatus
        });
    } catch (error) {
        console.error('Erro ao consultar status de pagamento:', error);
        return res.status(500).json({ error: 'Erro ao consultar status do pagamento.' });
    }
};

/**
 * Webhook para notificações assíncronas do Mercado Pago
 * POST /api/pagamentos/webhook
 */
exports.receberWebhook = async (req, res) => {
    const secret = (process.env.MERCADO_PAGO_WEBHOOK_SECRET || '').trim();
    if (process.env.NODE_ENV === 'production' && !secret) {
        console.warn('[WEBHOOK] MERCADO_PAGO_WEBHOOK_SECRET não configurado em produção.');
        return res.status(503).json({ error: 'Webhook indisponível.' });
    }
    if (secret && !verificarAssinaturaWebhook(req, secret)) {
        return res.status(401).json({ error: 'Assinatura de webhook inválida.' });
    }

    // Mercado Pago exige retorno 200 rápido para não reenviar Webhook
    res.status(200).send('OK');

    try {
        const query = req.query || {};
        const body = req.body || {};

        // Identifica o ID da transação
        const paymentId = query['data.id'] || query.id || body.data?.id;
        const type = query.type || body.type;

        if (!paymentId || (type && type !== 'payment')) {
            return;
        }

        // Consulta os dados do pagamento no Mercado Pago
        const pagamentoMP = await consultarPagamento(paymentId);
        if (!pagamentoMP) return;

        const reservaId = extrairReservaIdDeReferencia(pagamentoMP.external_reference);
        const statusMP = pagamentoMP.status;

        if (!reservaId) return;

        if (statusMP === 'approved') {
            await efetivarAprovacaoPagamento(
                reservaId,
                paymentId,
                pagamentoMP.payment_method_id || 'CARTAO_CREDITO',
                req.app,
                pagamentoMP.transaction_amount,
                pagamentoMP.currency_id
            );
        } else {
            let statusBanco = 'PENDENTE';
            if (statusMP === 'rejected' || statusMP === 'cancelled') statusBanco = 'RECUSADO';
            else if (statusMP === 'refunded') statusBanco = 'REEMBOLSADO';

            await db.query(
                `UPDATE pag_pagamento 
                 SET Pag_Status = ?, Pag_TransacaoId = ?, Pag_DataHora = NOW()
                 WHERE Res_Id = ? AND Pag_Status NOT IN ('APROVADO', 'REEMBOLSADO')`,
                [statusBanco, String(paymentId), reservaId]
            );
        }
    } catch (error) {
        console.error('Erro ao processar Webhook do Mercado Pago:', error);
    }
};

/**
 * Simula a aprovação imediata do pagamento para testes em ambiente de desenvolvimento
 * POST /api/pagamentos/simular-aprovacao/:reservaId
 */
exports.simularAprovacao = async (req, res) => {
    // Bloqueada incondicionalmente em produção e quando PAGAMENTO_SIMULADO !== 'true'
    if (process.env.NODE_ENV === 'production' || process.env.PAGAMENTO_SIMULADO !== 'true') {
        return res.status(404).json({ error: 'Rota não encontrada.' });
    }

    try {
        const { reservaId } = req.params;
        const usuarioId = req.usuario.id;

        if (!reservaId || isNaN(Number(reservaId))) {
            return res.status(400).json({ error: 'Identificador de reserva inválido.' });
        }

        const [reservas] = await db.query(
            `SELECT Res_Id, Res_Status, Hos_Hospede_Usu_Id, Res_ValorTotal FROM res_reserva WHERE Res_Id = ?`,
            [reservaId]
        );

        if (reservas.length === 0) {
            return res.status(404).json({ error: 'Reserva não encontrada.' });
        }

        const reserva = reservas[0];
        if (reserva.Hos_Hospede_Usu_Id !== usuarioId && req.usuario.tipo !== 'proprietario') {
            return res.status(403).json({ error: 'Acesso negado.' });
        }
        if (reserva.Res_Status !== 'PAGAMENTO_PENDENTE') {
            return res.status(400).json({ error: `Esta reserva está em status ${reserva.Res_Status} e não pode ser simulada.` });
        }

        const transacaoSimulada = `SIM_${Date.now()}`;
        const resultado = await efetivarAprovacaoPagamento(
            reservaId,
            transacaoSimulada,
            'PIX',
            req.app,
            reserva.Res_ValorTotal,
            'BRL'
        );
        if (!resultado.confirmada) {
            return res.status(409).json({
                error: 'O pagamento simulado não foi confirmado.',
                motivo: resultado.motivo,
                novoStatus: reserva.Res_Status
            });
        }

        return res.status(200).json({
            message: 'Pagamento simulado com sucesso! Reserva confirmada.',
            reservaId: Number(reservaId),
            novoStatus: 'CONFIRMADA'
        });
    } catch (error) {
        console.error('Erro ao simular aprovação de pagamento:', error);
        return res.status(500).json({ error: 'Erro ao simular aprovação do pagamento.' });
    }
};

exports.efetivarAprovacaoPagamento = efetivarAprovacaoPagamento;

exports.obterDadosBrick = async (req, res) => {
    try {
        const { reservaId } = req.params;
        const usuarioId = req.usuario.id;

        if (!reservaId || isNaN(Number(reservaId))) {
            return res.status(400).json({ error: 'Identificador de reserva inválido.' });
        }

        const [reservas] = await db.query(
            `SELECT r.Res_Id, r.Res_ValorTotal, r.Res_Status, r.Hos_Hospede_Usu_Id, u.Usu_Email
             FROM res_reserva r
             INNER JOIN usu_usuario u ON u.Usu_Id = r.Hos_Hospede_Usu_Id
             WHERE r.Res_Id = ?`,
            [reservaId]
        );

        if (reservas.length === 0) {
            return res.status(404).json({ error: 'Reserva não encontrada.' });
        }

        const reserva = reservas[0];
        if (reserva.Hos_Hospede_Usu_Id !== usuarioId && req.usuario.tipo !== 'proprietario') {
            return res.status(403).json({ error: 'Acesso negado: você não tem permissão para esta reserva.' });
        }

        if (reserva.Res_Status === 'CONFIRMADA') {
            return res.json({
                reservaId: reserva.Res_Id,
                valor: Number(reserva.Res_ValorTotal),
                reservaStatus: reserva.Res_Status,
                email: reserva.Usu_Email,
                publicKey: (process.env.MERCADO_PAGO_PUBLIC_KEY || '').trim() || null,
                simuladoDisponivel: false
            });
        }

        if (reserva.Res_Status !== 'PAGAMENTO_PENDENTE') {
            return res.status(400).json({ error: `Esta reserva encontra-se ${reserva.Res_Status.toLowerCase()} e não pode receber pagamentos.` });
        }

        const publicKey = (process.env.MERCADO_PAGO_PUBLIC_KEY || '').trim();
        if (!publicKey) {
            return res.status(503).json({ error: 'Chave pública do Mercado Pago não configurada.' });
        }

        return res.json({
            reservaId: reserva.Res_Id,
            valor: Number(reserva.Res_ValorTotal),
            reservaStatus: reserva.Res_Status,
            email: reserva.Usu_Email,
            publicKey,
            simuladoDisponivel: false
        });
    } catch (error) {
        console.error('Erro ao obter dados do Payment Brick:', error);
        return res.status(500).json({ error: 'Erro interno ao preparar pagamento.' });
    }
};

exports.processarPagamento = async (req, res) => {
    try {
        const { reservaId } = req.params;
        const usuarioId = req.usuario.id;

        if (!reservaId || isNaN(Number(reservaId))) {
            return res.status(400).json({ error: 'Identificador de reserva inválido.' });
        }

        const [reservas] = await db.query(
            `SELECT r.Res_Id, r.Res_ValorTotal, r.Res_Status, r.Hos_Hospede_Usu_Id,
                    u.Usu_Nome, u.Usu_Email
             FROM res_reserva r
             INNER JOIN usu_usuario u ON u.Usu_Id = r.Hos_Hospede_Usu_Id
             WHERE r.Res_Id = ?`,
            [reservaId]
        );

        if (reservas.length === 0) {
            return res.status(404).json({ error: 'Reserva não encontrada.' });
        }

        const reserva = reservas[0];
        if (reserva.Hos_Hospede_Usu_Id !== usuarioId && req.usuario.tipo !== 'proprietario') {
            return res.status(403).json({ error: 'Acesso negado: você não tem permissão para esta reserva.' });
        }

        if (reserva.Res_Status !== 'PAGAMENTO_PENDENTE') {
            return res.status(400).json({ error: `Esta reserva encontra-se ${reserva.Res_Status.toLowerCase()} e não pode receber pagamentos.` });
        }

        const formData = (req.body && typeof req.body.formData === 'object' && req.body.formData !== null)
            ? req.body.formData
            : (req.body || {});
        const paymentMethodId = typeof formData.payment_method_id === 'string' ? formData.payment_method_id.trim() : '';
        if (!paymentMethodId || !/^[a-zA-Z0-9_-]{2,40}$/.test(paymentMethodId)) {
            return res.status(400).json({ error: 'Método de pagamento inválido.' });
        }

        const isPix = paymentMethodId === 'pix';
        if (!isPix && (!formData.token || typeof formData.token !== 'string')) {
            return res.status(400).json({ error: 'Token do cartão ausente ou inválido.' });
        }

        const valorBanco = Number(Number(reserva.Res_ValorTotal).toFixed(2));
        const payerEmail = (formData.payer?.email && typeof formData.payer.email === 'string' && formData.payer.email.includes('@'))
            ? formData.payer.email.trim()
            : reserva.Usu_Email;

        const body = {
            transaction_amount: valorBanco,
            description: `Reserva #${reserva.Res_Id} - Recanto Camargo`,
            payment_method_id: paymentMethodId,
            external_reference: formatarReferenciaExterna(reserva.Res_Id),
            payer: {
                email: payerEmail,
                ...(formData.payer?.identification ? { identification: formData.payer.identification } : {})
            }
        };

        if (!isPix) {
            body.token = formData.token;
            body.installments = Number(formData.installments) || 1;
            if (formData.issuer_id) body.issuer_id = formData.issuer_id;
        }

        const idempotencyKey = `rc-brick-${reserva.Res_Id}-${paymentMethodId}-${formData.token || Date.now()}`;
        const pagamentoMp = await criarPagamento(body, idempotencyKey);

        const status = pagamentoMp?.status || 'pending';
        const paymentId = pagamentoMp?.id ? String(pagamentoMp.id) : null;

        if (status === 'approved' && paymentId) {
            await efetivarAprovacaoPagamento(
                reserva.Res_Id,
                paymentId,
                pagamentoMp?.payment_method_id || paymentMethodId,
                req.app,
                pagamentoMp?.transaction_amount ?? valorBanco,
                pagamentoMp?.currency_id || 'BRL'
            );
        }

        const txData = pagamentoMp?.point_of_interaction?.transaction_data || {};
        const pix = isPix && (txData.qr_code || txData.qr_code_base64 || txData.ticket_url)
            ? {
                qrCode: txData.qr_code || '',
                qrCodeBase64: txData.qr_code_base64 || null,
                ticketUrl: txData.ticket_url || null,
                expiraEm: pagamentoMp?.date_of_expiration || null
            }
            : null;

        if (status === 'rejected') {
            return res.status(400).json({ error: 'Pagamento recusado pela operadora. Revise os dados ou tente outro cartão.' });
        }

        return res.json({
            status,
            statusDetail: pagamentoMp?.status_detail || null,
            paymentId,
            pix
        });
    } catch (error) {
        console.error('Erro ao processar pagamento no Brick:', error?.message || error);
        return res.status(400).json({ error: 'Não foi possível validar os dados do pagamento. Revise e tente novamente.' });
    }
};
