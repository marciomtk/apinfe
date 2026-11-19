import { sql } from 'kysely';
import { conferirMunicipio } from '../../municipios.js';
import { z } from 'zod';
import type { Trx } from '../../../db/contexto.js';
import { gerarHashSenha, gerarSenhaInicial } from '../../../core/auth/senha.js';
import { cnpjValido, cpfValido } from '../../../core/documentos.js';
import { conflito, naoEncontrado, requisicaoInvalida, semPermissao } from '../../../core/erros.js';
import { zData, zEmail, zObrigatorio, zSoDigitos, zTexto, zUsuarioLogin, zUuid } from '../../../core/http.js';

export const zSituacao = z.enum(['ativo', 'suspenso', 'cancelado'], { error: 'Situação inválida' });

/** Mesmo formato do cadastro no frontend (pages/adm/clientes) */
export const zTenant = z
  .object({
    tipoPessoa: z.enum(['juridica', 'fisica'], { error: 'Tipo de pessoa inválido' }),
    documento: zSoDigitos,
    nome: zObrigatorio(150),
    razaoSocial: zTexto(150),
    inscricaoEstadual: zTexto(20),
    email: zEmail,
    telefone: zTexto(20),
    endereco: z.object({
      cep: zTexto(9),
      logradouro: zTexto(150),
      numero: zTexto(20),
      complemento: zTexto(100),
      bairro: zTexto(100),
      cidade: zTexto(100),
      /** Código IBGE do município (cMun do emitente na NF-e) */
      cidadeIbge: z.coerce.number().int().nullish(),
      estado: zTexto(2).transform((v) => v.toUpperCase()),
    }),
    admin: z.object({
      nome: zObrigatorio(120),
      cpf: zSoDigitos.optional().default(''),
      /** Login do administrador no ERP (único no sistema todo) */
      usuario: zUsuarioLogin,
      /** Recebe as boas-vindas e o link de "Esqueci minha senha" */
      email: zEmail,
      celular: zTexto(20),
      // Sem senha: a inicial é gerada no cadastro e só o próprio usuário a troca ("Esqueci minha senha").
      // A equipe do adm nunca define a senha do cliente (campo "senha" enviado é descartado).
    }),
    contrato: z.object({
      produtoId: zUuid,
      planoId: zUuid,
      valor: z.coerce.number({ error: 'Valor inválido' }).min(0).max(9_999_999),
      dataInicio: zData,
      dataVencimento: zData,
      diaCobranca: z.coerce.number().int().min(1, 'Entre 1 e 28').max(28, 'Entre 1 e 28'),
    }),
    situacao: zSituacao.default('ativo'),
    observacoes: zTexto(4000),
  })
  .superRefine((t, ctx) => {
    const valido = t.tipoPessoa === 'juridica' ? cnpjValido(t.documento) : cpfValido(t.documento);
    if (!valido) ctx.addIssue({ code: 'custom', path: ['documento'], message: t.tipoPessoa === 'juridica' ? 'CNPJ inválido' : 'CPF inválido' });
    if (t.admin.cpf && !cpfValido(t.admin.cpf)) ctx.addIssue({ code: 'custom', path: ['admin', 'cpf'], message: 'CPF inválido' });
    if (t.contrato.dataVencimento <= t.contrato.dataInicio)
      ctx.addIssue({ code: 'custom', path: ['contrato', 'dataVencimento'], message: 'Deve ser posterior ao início do contrato' });
  });

export type TenantEntrada = z.infer<typeof zTenant>;

/* ---------- Leitura ---------- */

/**
 * Tenants com o contrato vigente (o mais recente) e o administrador principal (o 1º usuário administrador),
 * numa ÚNICA consulta (LATERAL JOIN): uma ida e volta ao banco, com qualquer quantidade de tenants.
 */
const consultaTenants = (trx: Trx) =>
  trx
    .selectFrom('tenants as t')
    .leftJoinLateral(
      (eb) =>
        eb
          .selectFrom('contratos')
          .select(['id', 'produtoId', 'planoId', 'valor', 'dataInicio', 'dataVencimento', 'diaCobranca'])
          .whereRef('contratos.tenantId', '=', 't.id')
          .orderBy('dataInicio', 'desc')
          .orderBy('codigo', 'desc')
          .limit(1)
          .as('c'),
      (j) => j.onTrue(),
    )
    .leftJoinLateral(
      (eb) =>
        eb
          .selectFrom('usuarios')
          .select(['id', 'nome', 'cpf', 'usuario', 'email', 'celular'])
          .whereRef('usuarios.tenantId', '=', 't.id')
          .where('perfil', '=', 'administrador')
          .orderBy('codigo')
          .limit(1)
          .as('a'),
      (j) => j.onTrue(),
    )
    .selectAll('t')
    .select([
      'c.id as contratoId',
      'c.produtoId',
      'c.planoId',
      'c.valor',
      'c.dataInicio',
      'c.dataVencimento',
      'c.diaCobranca',
      'a.id as adminId',
      'a.nome as adminNome',
      'a.cpf as adminCpf',
      'a.usuario as adminUsuario',
      'a.email as adminEmail',
      'a.celular as adminCelular',
    ]);

type LinhaTenant = Awaited<ReturnType<ReturnType<typeof consultaTenants>['executeTakeFirstOrThrow']>>;

function paraTenant(t: LinhaTenant) {
  return {
    id: t.id,
    codigo: `C${String(t.codigo).padStart(4, '0')}`,
    tipoPessoa: t.tipoPessoa,
    documento: t.documento,
    nome: t.nome,
    razaoSocial: t.razaoSocial,
    inscricaoEstadual: t.inscricaoEstadual,
    email: t.email,
    telefone: t.telefone,
    endereco: { cep: t.cep, logradouro: t.logradouro, numero: t.numero, complemento: t.complemento, bairro: t.bairro, cidade: t.cidade, cidadeIbge: t.cidadeIbge, estado: t.uf },
    admin: {
      nome: t.adminNome ?? '',
      cpf: t.adminCpf ?? '',
      usuario: t.adminUsuario ?? '',
      email: t.adminEmail ?? '',
      celular: t.adminCelular ?? '',
    },
    contrato: {
      produtoId: t.produtoId ?? '',
      planoId: t.planoId ?? '',
      valor: Number(t.valor ?? 0),
      dataInicio: t.dataInicio ?? '',
      dataVencimento: t.dataVencimento ?? '',
      diaCobranca: t.diaCobranca ?? 10,
    },
    situacao: t.situacao,
    observacoes: t.observacoes,
    criadoEm: t.criadoEm.toISOString().slice(0, 10),
  };
}

async function linhaTenant(trx: Trx, id: string) {
  const t = await consultaTenants(trx).where('t.id', '=', id).executeTakeFirst();
  if (!t) throw naoEncontrado('Cliente não encontrado');
  return t;
}

export async function listarTenants(trx: Trx) {
  return (await consultaTenants(trx).orderBy('t.nome').execute()).map(paraTenant);
}

export async function obterTenant(trx: Trx, id: string) {
  return paraTenant(await linhaTenant(trx, id));
}

/* ---------- Gravação ---------- */

const colunasTenant = (d: TenantEntrada) => ({
  tipoPessoa: d.tipoPessoa,
  documento: d.documento,
  nome: d.nome,
  razaoSocial: d.tipoPessoa === 'juridica' ? d.razaoSocial : '',
  inscricaoEstadual: d.tipoPessoa === 'juridica' ? d.inscricaoEstadual : '',
  email: d.email,
  telefone: d.telefone,
  cep: d.endereco.cep,
  logradouro: d.endereco.logradouro,
  numero: d.endereco.numero,
  complemento: d.endereco.complemento,
  bairro: d.endereco.bairro,
  cidade: d.endereco.cidade,
  cidadeIbge: d.endereco.cidadeIbge ?? null,
  uf: d.endereco.estado,
  situacao: d.situacao,
  observacoes: d.observacoes,
});

/** Colunas do tenant com a cidade/UF oficiais do município escolhido (código IBGE) */
async function colunasComMunicipio(trx: Trx, d: TenantEntrada) {
  const c = colunasTenant(d);
  const m = await conferirMunicipio(trx, c.cidadeIbge);
  return m ? { ...c, cidade: m.nome, uf: m.uf } : c;
}

/** O plano precisa ser do produto escolhido (e ativo, em contrato novo ou troca de plano) */
async function conferirPlano(trx: Trx, contrato: TenantEntrada['contrato'], planoAtual?: string) {
  const plano = await trx.selectFrom('planos').select(['produtoId', 'ativo']).where('id', '=', contrato.planoId).executeTakeFirst();
  if (!plano || plano.produtoId !== contrato.produtoId) throw requisicaoInvalida('Plano não pertence ao produto informado', { 'contrato.planoId': 'Plano inválido' });
  if (!plano.ativo && contrato.planoId !== planoAtual) throw requisicaoInvalida('Plano inativo', { 'contrato.planoId': 'Plano inativo' });
}

/**
 * Usuário (login) e e-mail do administrador não repetem entre os usuários do ERP de todos os tenants:
 * o login não pede a empresa, e o "Esqueci minha senha" acha a conta pelo e-mail.
 */
async function conferirAcessoAdmin(trx: Trx, admin: { usuario: string; email: string }, adminAtual?: string) {
  const outros = await trx
    .selectFrom('usuarios')
    .select(['usuario', 'email'])
    .where((eb) => eb.or([eb('usuario', '=', admin.usuario), eb('email', '=', admin.email)]))
    .$if(!!adminAtual, (q) => q.where('id', '<>', adminAtual!))
    .execute();
  const campos: Record<string, string> = {};
  if (outros.some((o) => o.usuario === admin.usuario)) campos['admin.usuario'] = 'Este usuário já está em uso';
  if (outros.some((o) => o.email === admin.email)) campos['admin.email'] = 'Este e-mail já é usado por outro usuário';
  if (Object.keys(campos).length) throw conflito(Object.values(campos)[0], campos);
}

/**
 * Cadastra o tenant, o contrato e o 1º usuário (administrador, com uma senha inicial gerada aqui)
 * numa única transação. A rota envia a senha no e-mail de boas-vindas, depois de gravar.
 */
export async function criarTenant(trx: Trx, d: TenantEntrada, tipoUsuario: 'master' | 'operador') {
  if (tipoUsuario !== 'master' && d.situacao === 'cancelado') throw semPermissao('Seu usuário não pode cadastrar cliente cancelado');
  await conferirPlano(trx, d.contrato);
  await conferirAcessoAdmin(trx, d.admin);
  const senhaInicial = gerarSenhaInicial();

  const t = await trx.insertInto('tenants').values(await colunasComMunicipio(trx, d)).returning('id').executeTakeFirstOrThrow();
  // tenant_id explícito: a transação é da plataforma (o trigger gera o código no tenant novo)
  await trx.insertInto('contratos').values({ ...d.contrato, tenantId: t.id }).execute();
  await trx
    .insertInto('usuarios')
    .values({
      tenantId: t.id,
      nome: d.admin.nome,
      usuario: d.admin.usuario,
      email: d.admin.email,
      cpf: d.admin.cpf,
      celular: d.admin.celular,
      perfil: 'administrador',
      senhaHash: await gerarHashSenha(senhaInicial),
    })
    .execute();
  // Contas financeiras (conta padrão, caixa e cofre) e formas de pagamento padrão
  await sql`select criar_financeiro_padrao(${t.id}::uuid)`.execute(trx);
  await sql`select criar_contas_padrao(${t.id}::uuid)`.execute(trx);
  // Plano de contas (categorias financeiras) padrão
  await sql`select criar_categorias_padrao(${t.id}::uuid)`.execute(trx);
  await sql`select criar_categorias_caixa(${t.id}::uuid)`.execute(trx);
  await sql`select criar_categorias_receitas(${t.id}::uuid)`.execute(trx);
  // Grupos tributários de referência (revenda tributada e revenda com substituição tributária)
  await sql`select criar_grupos_tributarios_padrao(${t.id}::uuid)`.execute(trx);
  // Unidades de medida mais usadas (as categorias de produto a empresa cadastra)
  await sql`select criar_cadastros_estoque_padrao(${t.id}::uuid)`.execute(trx);
  // Modelos de etiqueta pré-cadastrados (A4 de 14 e 21, gôndola e rolo de 3 colunas), editáveis
  await sql`select criar_etiquetas_padrao(${t.id}::uuid)`.execute(trx);
  // Cliente padrão do PDV (CONSUMIDOR NÃO INFORMADO), editável; não pode ser excluído enquanto for o padrão
  await sql`select criar_cliente_consumidor_padrao(${t.id}::uuid)`.execute(trx);
  return { cliente: await obterTenant(trx, t.id), senhaInicial };
}

/** Alteração completa (só master): dados, contrato vigente e administrador principal */
export async function alterarTenant(trx: Trx, id: string, d: TenantEntrada) {
  const atual = await linhaTenant(trx, id);
  await conferirPlano(trx, d.contrato, atual.planoId ?? undefined);
  await conferirAcessoAdmin(trx, d.admin, atual.adminId ?? undefined);

  await trx.updateTable('tenants').set(await colunasComMunicipio(trx, d)).where('id', '=', id).execute();

  if (atual.contratoId) await trx.updateTable('contratos').set(d.contrato).where('id', '=', atual.contratoId).execute();
  else await trx.insertInto('contratos').values({ ...d.contrato, tenantId: id }).execute();

  if (atual.adminId) {
    await trx
      .updateTable('usuarios')
      .set({
        nome: d.admin.nome,
        usuario: d.admin.usuario,
        email: d.admin.email,
        cpf: d.admin.cpf,
        celular: d.admin.celular,
      })
      .where('id', '=', atual.adminId)
      .execute();
  }
  return obterTenant(trx, id);
}

/** Operador só suspende cliente ativo; master muda para qualquer situação */
export async function alterarSituacao(trx: Trx, id: string, situacao: z.infer<typeof zSituacao>, tipoUsuario: 'master' | 'operador') {
  const atual = await trx.selectFrom('tenants').select('situacao').where('id', '=', id).forUpdate().executeTakeFirst();
  if (!atual) throw naoEncontrado('Cliente não encontrado');
  if (tipoUsuario !== 'master' && !(situacao === 'suspenso' && atual.situacao === 'ativo')) throw semPermissao('Seu usuário só pode suspender clientes ativos');
  await trx.updateTable('tenants').set({ situacao }).where('id', '=', id).execute();
  return obterTenant(trx, id);
}

/** Exclui o tenant e TODOS os dados dele (cascade). Só master. */
export async function excluirTenant(trx: Trx, id: string) {
  const r = await trx.deleteFrom('tenants').where('id', '=', id).executeTakeFirst();
  if (!r.numDeletedRows) throw naoEncontrado('Cliente não encontrado');
}
