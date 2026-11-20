/**
 * Erro de negócio com status HTTP. Lance de qualquer camada; o middleware de erros responde
 * no formato padrão: { erro: string, codigo: string, campos?: { campo: mensagem } }.
 */
export class ErroApi extends Error {
  constructor(
    readonly status: number,
    message: string,
    readonly codigo = 'erro',
    readonly campos?: Record<string, string>,
  ) {
    super(message);
  }
}

export const requisicaoInvalida = (mensagem: string, campos?: Record<string, string>) => new ErroApi(400, mensagem, 'requisicao_invalida', campos);
export const naoAutenticado = (mensagem = 'Faça login para continuar') => new ErroApi(401, mensagem, 'nao_autenticado');
export const semPermissao = (mensagem = 'Seu usuário não tem permissão para esta ação') => new ErroApi(403, mensagem, 'sem_permissao');
export const naoEncontrado = (mensagem = 'Registro não encontrado') => new ErroApi(404, mensagem, 'nao_encontrado');
export const conflito = (mensagem: string, campos?: Record<string, string>) => new ErroApi(409, mensagem, 'conflito', campos);

/** Erros do Postgres que viram respostas amigáveis */
export function traduzirErroBanco(e: unknown): ErroApi | undefined {
  const err = e as { code?: string; constraint?: string; message?: string };
  switch (err?.code) {
    case '23505': { // unique_violation
      const u = UNICOS[err.constraint ?? ''];
      return u ? conflito(u.mensagem, u.campo ? { [u.campo]: u.mensagem } : undefined) : conflito('Já existe um registro com estes dados');
    }
    case '23503': // foreign_key_violation
      return conflito('Registro vinculado a outros dados: não pode ser alterado ou excluído');
    case '23514': // check_violation
    case '22P02': // invalid_text_representation (ex.: uuid inválido)
      return requisicaoInvalida('Dados inválidos');
    case '42501': // RLS / permissão
      return semPermissao('Acesso negado a este registro');
    case 'P0001': // raise exception das regras do banco
      return requisicaoInvalida(err.message ?? 'Operação não permitida');
    // Regras das funções do banco (ex.: registrar_venda_pdv): SQLSTATE próprios com o status HTTP
    case 'PV400':
      return requisicaoInvalida(err.message ?? 'Operação não permitida');
    case 'PV403':
      return semPermissao(err.message);
    case 'PV404':
      return naoEncontrado(err.message);
    case 'PV409':
      return conflito(err.message ?? 'Operação não permitida');
    // Disputa por trava que sobrou depois das repetições automáticas: o cliente pode tentar de novo
    case '40P01': // deadlock_detected
    case '40001': // serialization_failure
    case '55P03': // lock_not_available (lock_timeout)
      return new ErroApi(503, 'O sistema está ocupado no momento. Tente de novo.', 'ocupado');
  }
  return undefined;
}

/**
 * Mensagem e campo (caminho no corpo da requisição) por índice único do banco.
 * Sem campo quando o caminho depende da tela (ex.: o e-mail de usuário do ERP é `admin.email` no cadastro
 * de cliente): nesses casos o serviço confere antes de gravar e aponta o campo certo.
 */
const UNICOS: Record<string, { mensagem: string; campo?: string }> = {
  tenants_documento_key: { mensagem: 'Já existe um cliente com este CPF/CNPJ', campo: 'documento' },
  usuarios_email_uk: { mensagem: 'Este e-mail já é usado por outro usuário' },
  usuarios_usuario_uk: { mensagem: 'Este usuário já está em uso' },
  usuarios_plataforma_usuario_uk: { mensagem: 'Este usuário já está em uso', campo: 'usuario' },
  usuarios_plataforma_email_uk: { mensagem: 'Este e-mail já é usado por outro usuário do adm', campo: 'email' },
  produtos_codigo_uk: { mensagem: 'Já existe um produto com este código', campo: 'codigo' },
  pessoas_documento_uk: { mensagem: 'Já existe um cadastro com este CPF/CNPJ', campo: 'documento' },
  app_projetos_pasta_uk: { mensagem: 'Já existe um projeto usando esta pasta', campo: 'pasta' },
  app_versoes_versao_uk: { mensagem: 'Esta versão já foi publicada neste projeto' },
  perfis_acesso_nome_uk: { mensagem: 'Já existe um perfil de acesso com este nome', campo: 'nome' },
  contas_financeiras_nome_uk: { mensagem: 'Já existe uma conta financeira com este nome', campo: 'nome' },
  formas_pagamento_nome_uk: { mensagem: 'Já existe uma forma de pagamento com este nome', campo: 'nome' },
  categorias_financeiras_nome_uk: { mensagem: 'Já existe uma categoria com esta descrição neste nível', campo: 'nome' },
  estoque_categorias_nome_uk: { mensagem: 'Já existe uma categoria com este nome', campo: 'nome' },
  estoque_marcas_nome_uk: { mensagem: 'Já existe uma marca com este nome', campo: 'nome' },
  estoque_unidades_sigla_uk: { mensagem: 'Já existe uma unidade com esta sigla', campo: 'sigla' },
  estoque_variacoes_descricao_uk: { mensagem: 'Já existe uma variação com esta descrição', campo: 'descricao' },
  centros_custo_nome_uk: { mensagem: 'Já existe um centro de custo com este nome', campo: 'nome' },
};
