import { useState } from 'react';
import { usePreferencias } from '../hooks/usePreferencias';
import { useNavigate, useLocation } from 'react-router-dom';
import { Form } from 'react-bootstrap';
import LayoutAutenticacao from '../components/UI/LayoutAutenticacao';
import Entrada from '../components/UI/Entrada';
import EntradaSenha from '../components/UI/EntradaSenha';
import Botao from '../components/UI/Botao';
import LinkAutenticacao from '../components/UI/LinkAutenticacao';
import { useAutenticacao } from '../hooks/useAutenticacao';
import logoPng from '../assets/img/artes/logo.webp';
import basilicaPng from '../assets/img/artes/basilica.webp';

function Login() {
  const { t } = usePreferencias();
  const [dados, setDados] = useState({ email: '', senha: '' });
  const [erro, setErro] = useState('');
  const [aviso, setAviso] = useState('');
  const [desafio2FA, setDesafio2FA] = useState(null);
  const [codigo2FA, setCodigo2FA] = useState('');
  const { login, verificar2FA, reenviar2FA } = useAutenticacao();
  const navigate = useNavigate();
  const location = useLocation();

  const handleChange = (e) => {
    const { name, value } = e.target;
    setDados(prev => ({ ...prev, [name]: value }));
  };

  const redirecionarAposLogin = () => {
    const from = location.state?.from;
    const destinoSeguro = typeof from === 'string' && from.startsWith('/') && !from.startsWith('//') ? from : '/';
    navigate(destinoSeguro, { replace: true });
  };

  const handleSubmit = async (e) => {
    e.preventDefault();
    setErro('');
    setAviso('');

    if (desafio2FA) {
      const resultado = await verificar2FA(desafio2FA, codigo2FA);
      if (resultado.sucesso) {
        redirecionarAposLogin();
      } else {
        setErro(resultado.mensagem);
      }
      return;
    }

    const resultado = await login(dados.email, dados.senha);
    if (resultado.sucesso) {
      redirecionarAposLogin();
    } else if (resultado.requer2FA) {
      setDesafio2FA(resultado.desafioToken);
      setAviso(resultado.mensagem || t('Código de verificação enviado para o seu e-mail.'));
    } else {
      setErro(resultado.mensagem);
      setDados(prev => ({ ...prev, senha: '' }));
    }
  };

  const handleReenviar2FA = async () => {
    setErro('');
    setAviso('');
    const resultado = await reenviar2FA(desafio2FA);
    if (resultado.sucesso) {
      setDesafio2FA(resultado.desafioToken);
      setAviso(resultado.mensagem || t('Novo código enviado para o seu e-mail.'));
    } else {
      setErro(resultado.mensagem);
    }
  };

  return (
    <LayoutAutenticacao
      imagemFundo={basilicaPng}
      imagemLogo={logoPng}
      titulo={t("Acesse sua conta")}
      subtitulo={t("Bem-vindo ao seu recanto de paz")}
    >
      <Form onSubmit={handleSubmit}>
        {erro && <div className="alerta-erro mb-3">{erro}</div>}
        {aviso && <div className="alerta-sucesso mb-3">{aviso}</div>}

        {!desafio2FA ? (
          <>
            <Entrada
              tipo="email"
              nome="email"
              placeholder={t("Insira seu email")}
              valor={dados.email}
              onChange={handleChange}
              required
            />

            <EntradaSenha
              nome="senha"
              placeholder={t("Insira sua senha")}
              valor={dados.senha}
              onChange={handleChange}
              required
            />

            <Botao larguraTotal efeitoOnda type="submit">
              {t("Login")}
            </Botao>
          </>
        ) : (
          <>
            <Entrada
              tipo="text"
              nome="codigo2FA"
              placeholder={t("Código de 6 dígitos enviado no e-mail")}
              valor={codigo2FA}
              onChange={(e) => setCodigo2FA(e.target.value)}
              required
            />

            <Botao larguraTotal efeitoOnda type="submit">
              {t("Verificar código")}
            </Botao>

            <div className="text-center mt-2">
              <button type="button" className="btn btn-link text-white p-0" onClick={handleReenviar2FA}>
                {t("Reenviar código")}
              </button>
            </div>
          </>
        )}

        <div className="container-link-autenticacao text-center mt-3">
          <span className="text-white">{t("Ainda não tem conta?")} </span>
          <LinkAutenticacao para="/Cadastro" variante="destaque">
            {t("Criar conta")}
          </LinkAutenticacao>
        </div>

        <div className="text-center mt-2">
          <LinkAutenticacao para="/RecuperarSenha" variante="secundario">
            {t("Esqueceu a senha?")}
          </LinkAutenticacao>
        </div>

        <div className="text-center mt-3 pt-1">
          <div className="d-flex justify-content-center align-items-center gap-2">
            <LinkAutenticacao para="/TermosDeUso" variante="secundario" style={{ fontSize: '0.82rem', opacity: 0.85 }}>
              {t("Termos de Uso")}
            </LinkAutenticacao>
            <span className="text-white-50" style={{ fontSize: '0.75rem' }}>•</span>
            <LinkAutenticacao para="/Privacidade" variante="secundario" style={{ fontSize: '0.82rem', opacity: 0.85 }}>
              {t("Privacidade")}
            </LinkAutenticacao>
          </div>
        </div>

        <div className="d-lg-none">
          <hr className="border-white opacity-25 my-4" />
          <div className="text-center mb-4">
            <LinkAutenticacao para="/" variante="secundario">
              <i className="bi bi-arrow-left me-2"></i>
              {t("Voltar para o site")}
            </LinkAutenticacao>
          </div>
        </div>
      </Form>
    </LayoutAutenticacao>
  );
}

export default Login;