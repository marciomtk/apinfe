import { comPlataforma } from '../db/contexto.js';

/**
 * Log de login (com sucesso ou não). As gravações de dados são logadas pelo próprio banco (trigger tg_log);
 * o login não grava nada, por isso é registrado aqui. Falha ao logar não impede o login.
 */
export async function registrarLogin(dados: {
  escopo: 'plataforma' | 'erp';
  sucesso: boolean;
  /** O que foi digitado (usuário ou e-mail), também quando não existe conta */
  login: string;
  tenantId?: string;
  usuario?: { id: string; nome: string; login: string } | null;
}) {
  try {
    await comPlataforma(undefined, (trx) =>
      trx
        .insertInto('logs')
        .values({
          escopo: dados.escopo,
          tenantId: dados.tenantId ?? null,
          usuarioId: dados.usuario?.id ?? null,
          usuarioNome: dados.usuario?.nome ?? '',
          usuarioLogin: dados.usuario?.login ?? dados.login,
          acao: dados.sucesso ? 'login' : 'login_falhou',
          entidade: dados.escopo === 'plataforma' ? 'usuarios_plataforma' : 'usuarios',
          registroId: dados.usuario?.id ?? '',
          registroDescricao: dados.usuario?.nome ?? dados.login,
        })
        .execute(),
    );
  } catch (e) {
    console.error('Falha ao registrar o log de login:', e);
  }
}
