import { createContext, useState, useEffect, useCallback } from 'react';
import PropTypes from 'prop-types';
import { API_BASE, IS_API_AVAILABLE } from '../utils/api';

export const AuthContext = createContext(null);

export function ContextoAutenticacao({ children }) {
  const [usuario, setUsuario] = useState(null);
  const [carregando, setCarregando] = useState(true);

  // Quando o app carregar, verificar se existe um cookie de sessão válido no Back-end
  useEffect(() => {
    if (!IS_API_AVAILABLE) {
      setCarregando(false);
      return;
    }
    fetch(`${API_BASE}/api/usuarios/sessao`, { credentials: 'include' })
      .then(res => {
        if (!res.ok) throw new Error('Falha ao verificar sessão');
        return res.json();
      })
      .then(data => {
        if (data?.usuario === null) {
          try {
            localStorage.removeItem('recanto_reservas_cliente');
          } catch { /* ignore */ }
          setUsuario(null);
          return;
        }
        if (data?.usuario) setUsuario(data.usuario);
      })
      .catch(() => {
        // Rede ou indisponibilidade (ex.: 503) não comprovam transição para não autenticado.
      })
      .finally(() => {
        setCarregando(false);
      });
  }, []);

  const login = useCallback(async (email, senha) => {
    if (!IS_API_AVAILABLE) {
      return { sucesso: false, mensagem: 'Servidor indisponível no ambiente de demonstração.' };
    }
    try {
      const res = await fetch(`${API_BASE}/api/usuarios/login`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ email, senha }),
        credentials: 'include'
      });

      const data = await res.json();

      if (res.ok) {
        if (data.requer2FA) {
          return { sucesso: false, requer2FA: true, desafioToken: data.desafioToken, mensagem: data.message };
        }
        setUsuario(data.usuario);
        return { sucesso: true };
      } else {
        return { sucesso: false, mensagem: data.error || 'Email ou senha inválidos.' };
      }
    } catch (e) {
      console.error('Erro no login:', e);
      return { sucesso: false, mensagem: 'Erro de conexão com o servidor.' };
    }
  }, []);

  const registrar = useCallback(async (dados) => {
    if (!IS_API_AVAILABLE) {
      return { sucesso: false, mensagem: 'Servidor indisponível no ambiente de demonstração.' };
    }
    try {
      const resCadastro = await fetch(`${API_BASE}/api/usuarios/cadastro`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(dados)
      });

      const dataCadastro = await resCadastro.json();

      if (resCadastro.ok) {
        // Como o cadastro não devolve token, fazemos o login automaticamente
        return await login(dados.email, dados.senha);
      } else {
        return { sucesso: false, mensagem: dataCadastro.error || 'Erro ao criar conta.' };
      }
    } catch (e) {
      console.error('Erro no registro:', e);
      return { sucesso: false, mensagem: 'Erro de conexão com o servidor.' };
    }
  }, [login]);

  const logout = useCallback(async () => {
    if (IS_API_AVAILABLE) {
      try {
        await fetch(`${API_BASE}/api/usuarios/logout`, { 
          method: 'POST',
          credentials: 'include'
        });
      } catch (e) {
        console.error('Erro ao fazer logout:', e);
      }
    }
    try {
      localStorage.removeItem('recanto_reservas_cliente');
    } catch { /* ignore */ }
    setUsuario(null);
  }, []);

  const atualizarUsuario = useCallback((novosDados) => {
    setUsuario(antigo => (antigo ? { ...antigo, ...novosDados } : null));
  }, []);

  const verificar2FA = useCallback(async (desafioToken, codigo) => {
    if (!IS_API_AVAILABLE) {
      return { sucesso: false, mensagem: 'Servidor indisponível no ambiente de demonstração.' };
    }
    try {
      const res = await fetch(`${API_BASE}/api/usuarios/login/verificar-2fa`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ desafioToken, codigo }),
        credentials: 'include'
      });
      const data = await res.json();
      if (res.ok) {
        setUsuario(data.usuario);
        return { sucesso: true };
      }
      return { sucesso: false, mensagem: data.error || 'Código inválido.' };
    } catch (e) {
      console.error('Erro ao verificar 2FA:', e);
      return { sucesso: false, mensagem: 'Erro de conexão com o servidor.' };
    }
  }, []);

  const reenviar2FA = useCallback(async (desafioToken) => {
    if (!IS_API_AVAILABLE) {
      return { sucesso: false, mensagem: 'Servidor indisponível no ambiente de demonstração.' };
    }
    try {
      const res = await fetch(`${API_BASE}/api/usuarios/login/reenviar-2fa`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ desafioToken }),
        credentials: 'include'
      });
      const data = await res.json();
      if (res.ok) {
        return { sucesso: true, desafioToken: data.desafioToken, mensagem: data.message };
      }
      return { sucesso: false, mensagem: data.error || 'Não foi possível reenviar o código.' };
    } catch (e) {
      console.error('Erro ao reenviar 2FA:', e);
      return { sucesso: false, mensagem: 'Erro de conexão com o servidor.' };
    }
  }, []);

  if (carregando) {
    return (
      <div className="d-flex justify-content-center align-items-center" style={{ height: '100vh', background: 'var(--azul-escuro)' }}>
        <div className="spinner-border text-warning" role="status">
          <span className="visually-hidden">Carregando...</span>
        </div>
      </div>
    );
  }

  return (
    <AuthContext.Provider value={{ usuario, autenticado: !!usuario, tipo: usuario?.tipo, login, verificar2FA, reenviar2FA, registrar, logout, atualizarUsuario }}>
      {children}
    </AuthContext.Provider>
  );
}

ContextoAutenticacao.propTypes = {
  children: PropTypes.node.isRequired
};
