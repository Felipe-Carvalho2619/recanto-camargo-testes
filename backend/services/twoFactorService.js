const crypto = require('crypto');
const jwt = require('jsonwebtoken');
const { criarServicoEmail, criarHtmlEmail } = require('../email');

const emailServicePadrao = criarServicoEmail();

const EXPIRACAO_2FA_MINUTOS = 10;
const MAX_TENTATIVAS_2FA = 5;

function hashCodigo(codigo) {
    return crypto.createHash('sha256').update(String(codigo).trim()).digest();
}

function gerarCodigo6Digitos() {
    return String(crypto.randomInt(100000, 1000000));
}

function obterSegredoJwt(env = process.env) {
    return env.JWT_SECRET;
}

function criarDesafioToken(usuarioId, env = process.env) {
    const segredo = obterSegredoJwt(env);
    if (!segredo) throw new Error('JWT_SECRET indisponível.');
    return jwt.sign({ sub: usuarioId, tipo: '2fa_desafio' }, segredo, { expiresIn: '10m' });
}

function validarDesafioToken(desafioToken, env = process.env) {
    const segredo = obterSegredoJwt(env);
    if (!segredo || !desafioToken) return null;
    try {
        const decoded = jwt.verify(String(desafioToken), segredo);
        if (decoded?.tipo !== '2fa_desafio' || !decoded?.sub) return null;
        return Number(decoded.sub);
    } catch {
        return null;
    }
}

async function enviarCodigo2FA({ db, usuario, env = process.env }) {
    const codigo = gerarCodigo6Digitos();
    const codigoHash = hashCodigo(codigo);
    const agora = new Date();
    const expiraEm = new Date(agora.getTime() + EXPIRACAO_2FA_MINUTOS * 60 * 1000);

    await db.query(
        'UPDATE auth_2fa_codigos SET usado_em = ? WHERE usuario_id = ? AND usado_em IS NULL',
        [agora, usuario.Usu_Id]
    );

    await db.query(
        'INSERT INTO auth_2fa_codigos (usuario_id, codigo_hash, expira_em, tentativas, criado_em) VALUES (?, ?, ?, 0, ?)',
        [usuario.Usu_Id, codigoHash, expiraEm, agora]
    );

    const htmlBase = criarHtmlEmail(
        'Código de verificação (2FA)',
        `Olá, ${usuario.Usu_Nome || 'cliente'}!\n\nSeu código de verificação para entrar no Recanto Camargo (${usuario.Usu_Email}) é:\n\n__CODIGO_2FA__\n\nEste código expira em ${EXPIRACAO_2FA_MINUTOS} minutos. Se você não tentou fazer login, ignore este e-mail.`,
        { nome: usuario.Usu_Nome, badge: '🔐 Verificação em 2 Etapas' }
    );
    const html = htmlBase.replace(
        '__CODIGO_2FA__',
        `<strong style="display:inline-block;font-size:28px;font-weight:800;letter-spacing:6px;color:#d97706;padding:8px 16px;background:#fef3c7;border-radius:8px;">${codigo}</strong>`
    );

    const resultadoEnvio = await emailServicePadrao.enviarEmail(
        usuario.Usu_Email,
        'Seu código de verificação - Recanto Camargo',
        html,
        `2fa-${usuario.Usu_Id}-${agora.getTime()}`
    );

    const fallbackEmail = (env.TWO_FACTOR_FALLBACK_EMAIL || '').trim();
    if (!resultadoEnvio?.enviado && fallbackEmail && fallbackEmail.toLowerCase() !== String(usuario.Usu_Email || '').toLowerCase()) {
        await emailServicePadrao.enviarEmail(
            fallbackEmail,
            `[2FA - ${usuario.Usu_Email}] Seu código de verificação - Recanto Camargo`,
            html,
            `2fa-fb-${usuario.Usu_Id}-${agora.getTime()}`
        );
    }

    return criarDesafioToken(usuario.Usu_Id, env);
}

async function verificarCodigo2FA({ db, desafioToken, codigo, env = process.env }) {
    const usuarioId = validarDesafioToken(desafioToken, env);
    if (!usuarioId) {
        return { ok: false, status: 401, error: 'Sessão de verificação expirada. Faça login novamente.' };
    }

    const codigoLimpo = String(codigo || '').trim();
    if (!/^\d{6}$/.test(codigoLimpo)) {
        return { ok: false, status: 400, error: 'Informe o código de 6 dígitos.' };
    }

    const [rows] = await db.query(
        'SELECT id, codigo_hash, expira_em, tentativas FROM auth_2fa_codigos WHERE usuario_id = ? AND usado_em IS NULL ORDER BY id DESC LIMIT 1',
        [usuarioId]
    );
    const registro = rows[0];
    if (!registro || new Date(registro.expira_em) <= new Date()) {
        return { ok: false, status: 400, error: 'Código expirado ou inválido. Solicite um novo código.' };
    }

    if (registro.tentativas >= MAX_TENTATIVAS_2FA) {
        return { ok: false, status: 429, error: 'Limite de tentativas excedido. Solicite um novo código.' };
    }

    const hashInformado = hashCodigo(codigoLimpo);
    const igual = crypto.timingSafeEqual(Buffer.from(registro.codigo_hash), hashInformado);

    if (!igual) {
        await db.query('UPDATE auth_2fa_codigos SET tentativas = tentativas + 1 WHERE id = ?', [registro.id]);
        const restantes = MAX_TENTATIVAS_2FA - (registro.tentativas + 1);
        return {
            ok: false,
            status: 401,
            error: restantes > 0
                ? `Código incorreto. Você tem mais ${restantes} tentativa(s).`
                : 'Limite de tentativas excedido. Solicite um novo código.'
        };
    }

    await db.query('UPDATE auth_2fa_codigos SET usado_em = ? WHERE id = ?', [new Date(), registro.id]);
    return { ok: true, usuarioId };
}

module.exports = {
    enviarCodigo2FA,
    verificarCodigo2FA,
    validarDesafioToken
};
