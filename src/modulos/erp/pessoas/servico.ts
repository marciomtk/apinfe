/*
 * MÓDULO DE REFERÊNCIA do ERP. Para criar um módulo novo, copie esta pasta e siga o mesmo formato:
 *  - toda função recebe a transação do tenant (trx) — nunca o `db` direto;
 *  - não filtre nem grave tenant_id/codigo: o banco faz isso (RLS + triggers);
 *  - valide a entrada com zod e devolva um formato público (paraX), sem colunas internas.
 */
import { z } from 'zod';
import { sql } from 'kysely';
import { conferirMunicipio } from '../../municipios.js';
import type { Trx } from '../../../db/contexto.js';
import type { Pessoa } from '../../../db/esquema.js';
import { cnpjValido, cpfValido } from '../../../core/documentos.js';
import { naoEncontrado, requisicaoInvalida } from '../../../core/erros.js';
import { zObrigatorio, zPaginacao, zSoDigitos, zTexto } from '../../../core/http.js';

/** Telefone/CEP: grava só dígitos (a tela aplica a máscara) */
const zDigitos = (max: number) => zSoDigitos.pipe(z.string().max(max, 'Número inválido')).default('');
const zListaEmails = z
  .array(z.string().trim().toLowerCase().pipe(z.email({ error: 'E-mail inválido' })))
  .max(20)
  .default([])
  .transform((l) => [...new Set(l)]);

const zContato = z.object({
  nome: zTexto(120),
  email: z
    .string()
    .trim()
    .toLowerCase()
    .max(150)
    .default('')
    .refine((v) => !v || z.email().safeParse(v).success, 'E-mail inválido'),
  telefoneComercial: zDigitos(11),
  telefoneCelular: zDigitos(11),
  cargo: zTexto(80),
});

export const zPessoa = z
  .object({
    tipoPessoa: z.enum(['juridica', 'fisica', 'estrangeira'], { error: 'Tipo de pessoa inválido' }),
    documento: z.string().trim().max(30).default(''),
    nome: zObrigatorio(150),
    razaoSocial: zTexto(150),
    papeis: z.object({ cliente: z.boolean(), fornecedor: z.boolean(), transportadora: z.boolean() }),
    emails: zListaEmails,
    telefoneComercial: zDigitos(11),
    telefoneCelular: zDigitos(11),
    whatsapp: zDigitos(13),
    cobrancaEmails: zListaEmails,
    dataAbertura: z
      .string()
      .regex(/^\d{4}-\d{2}-\d{2}$/, 'Data inválida')
      .nullish()
      .or(z.literal('').transform(() => null)),
    rg: zTexto(20),
    optanteSimples: z.boolean().default(false),
    indicadorIE: z.enum(['', '1', '2', '9']).default(''),
    inscricaoEstadual: zTexto(20),
    inscricaoMunicipal: zTexto(20),
    inscricaoSuframa: zTexto(20),
    endereco: z
      .object({
        pais: zTexto(60),
        cep: zSoDigitos.pipe(z.string().max(8)).default(''),
        logradouro: zTexto(150),
        numero: zTexto(20),
        complemento: zTexto(100),
        bairro: zTexto(100),
        cidade: zTexto(100),
        /** Código IBGE do município; com ele, a API grava o nome e a UF oficiais */
        cidadeIbge: z.coerce.number().int().nullish(),
        estado: zTexto(2).transform((v) => v.toUpperCase()),
      })
      .partial()
      .default({}),
    contatos: z
      .array(zContato)
      .max(30)
      .default([])
      // Linhas em branco do formulário não são gravadas
      .transform((l) => l.filter((k) => k.nome || k.email || k.telefoneComercial || k.telefoneCelular || k.cargo)),
    observacoes: zTexto(4000),
    ativo: z.boolean().default(true),
  })
  .transform((p) => ({
    ...p,
    // CPF/CNPJ só com dígitos; identificador estrangeiro fica como digitado
    documento: p.tipoPessoa === 'estrangeira' ? p.documento : p.documento.replace(/\D/g, ''),
  }))
  .superRefine((p, ctx) => {
    if (!p.papeis.cliente && !p.papeis.fornecedor && !p.papeis.transportadora)
      ctx.addIssue({ code: 'custom', path: ['papeis'], message: 'Selecione ao menos uma opção' });
    if (p.documento && p.tipoPessoa === 'juridica' && !cnpjValido(p.documento)) ctx.addIssue({ code: 'custom', path: ['documento'], message: 'CNPJ inválido' });
    if (p.documento && p.tipoPessoa === 'fisica' && !cpfValido(p.documento)) ctx.addIssue({ code: 'custom', path: ['documento'], message: 'CPF inválido' });
    for (const [campo, v] of [
      ['telefoneComercial', p.telefoneComercial],
      ['telefoneCelular', p.telefoneCelular],
    ] as const)
      if (v && v.length < 10) ctx.addIssue({ code: 'custom', path: [campo], message: 'Telefone incompleto' });
    if (p.endereco.cep && p.endereco.cep.length !== 8) ctx.addIssue({ code: 'custom', path: ['endereco', 'cep'], message: 'CEP incompleto' });
  });


type PessoaEntrada = z.infer<typeof zPessoa>;

/** `codigo` é o número sequencial gerado pelo sistema (por empresa); não há código digitado pelo usuário */
const paraPessoa = (p: Pessoa) => ({
  id: p.id,
  codigo: Number(p.codigo),
  tipoPessoa: p.tipoPessoa,
  documento: p.documento,
  nome: p.nome,
  razaoSocial: p.razaoSocial,
  papeis: { cliente: p.cliente, fornecedor: p.fornecedor, transportadora: p.transportadora },
  emails: p.emails,
  telefoneComercial: p.telefone,
  telefoneCelular: p.telefoneCelular,
  whatsapp: p.whatsapp,
  cobrancaEmails: p.cobrancaEmails,
  dataAbertura: p.dataAbertura,
  rg: p.rg,
  optanteSimples: p.optanteSimples,
  indicadorIE: p.indicadorIe,
  inscricaoEstadual: p.inscricaoEstadual,
  inscricaoMunicipal: p.inscricaoMunicipal,
  inscricaoSuframa: p.inscricaoSuframa,
  endereco: { pais: p.pais, cep: p.cep, logradouro: p.logradouro, numero: p.numero, complemento: p.complemento, bairro: p.bairro, cidade: p.cidade, cidadeIbge: p.cidadeIbge, estado: p.uf },
  contatos: p.contatos ?? [],
  observacoes: p.observacoes,
  ativo: p.ativo,
  criadoEm: p.criadoEm,
  atualizadoEm: p.atualizadoEm,
});

const colunas = (p: PessoaEntrada) => {
  const estrangeira = p.tipoPessoa === 'estrangeira';
  const pj = p.tipoPessoa === 'juridica';
  return {
    tipoPessoa: p.tipoPessoa,
    documento: p.documento,
    nome: p.nome,
    razaoSocial: pj ? p.razaoSocial : '',
    cliente: p.papeis.cliente,
    fornecedor: p.papeis.fornecedor,
    transportadora: p.papeis.transportadora,
    emails: p.emails,
    telefone: p.telefoneComercial,
    telefoneCelular: p.telefoneCelular,
    whatsapp: p.whatsapp,
    cobrancaEmails: p.cobrancaEmails,
    dataAbertura: p.dataAbertura ?? null,
    rg: p.tipoPessoa === 'fisica' ? p.rg : '',
    optanteSimples: pj ? p.optanteSimples : false,
    // Estrangeira não tem dados fiscais brasileiros
    indicadorIe: estrangeira ? ('' as const) : p.indicadorIE,
    inscricaoEstadual: estrangeira ? '' : p.inscricaoEstadual,
    inscricaoMunicipal: pj ? p.inscricaoMunicipal : '',
    inscricaoSuframa: pj ? p.inscricaoSuframa : '',
    pais: estrangeira ? p.endereco.pais || '' : 'Brasil',
    cep: estrangeira ? '' : (p.endereco.cep ?? ''),
    logradouro: p.endereco.logradouro ?? '',
    numero: p.endereco.numero ?? '',
    complemento: p.endereco.complemento ?? '',
    bairro: p.endereco.bairro ?? '',
    cidade: p.endereco.cidade ?? '',
    cidadeIbge: estrangeira ? null : (p.endereco.cidadeIbge ?? null),
    uf: estrangeira ? '' : (p.endereco.estado ?? ''),
    contatos: JSON.stringify(p.contatos),
    observacoes: p.observacoes,
    ativo: p.ativo,
  };
};

/** Escapa % e _ para usar o texto num ILIKE */
const like = (v: string) => `%${v.replace(/[%_\\]/g, (c) => `\\${c}`)}%`;

const ORDENAVEIS = ['codigo', 'nome', 'documento', 'email', 'telefone', 'situacao'] as const;

export const zFiltroPessoas = zPaginacao.extend({
  busca: z.string().trim().optional(),
  papel: z.enum(['cliente', 'fornecedor', 'transportadora']).optional(),
  situacao: z.enum(['ativo', 'inativo', 'todos']).default('ativo'),
  // "Mais filtros" da lista (texto parcial, sem diferenciar maiúsculas)
  documento: z.string().trim().optional(),
  inscricaoEstadual: z.string().trim().optional(),
  inscricaoMunicipal: z.string().trim().optional(),
  pais: z.string().trim().optional(),
  cidade: z.string().trim().optional(),
  uf: z.string().trim().optional(),
  nome: z.string().trim().optional(),
  razaoSocial: z.string().trim().optional(),
  codigo: z.string().trim().optional(),
  /** Tipos de pessoa separados por vírgula ("juridica,fisica"); texto livre ("Jurídica", "fís"…) também vale */
  tipo: z.string().trim().optional(),
  ordem: z.enum(ORDENAVEIS).default('nome'),
  direcao: z.enum(['asc', 'desc']).default('asc'),
});

type FiltroPessoas = z.infer<typeof zFiltroPessoas>;

/** Filtros comuns (tudo menos a situação, que define as abas e os contadores) */
function filtrar(trx: Trx, f: FiltroPessoas) {
  let q = trx.selectFrom('pessoas');
  if (f.papel) q = q.where(f.papel, '=', true);
  const busca = f.busca;
  if (busca) {
    const termo = like(busca);
    const digitos = busca.replace(/\D/g, '');
    q = q.where((eb) =>
      eb.or([
        eb('nome', 'ilike', termo),
        eb('razaoSocial', 'ilike', termo),
        eb(sql<string>`array_to_string(emails, ' ')`, 'ilike', termo),
        ...(digitos ? [eb('documento', 'like', `%${digitos}%`)] : []),
        ...(/^\d+$/.test(busca) ? [eb('codigo', '=', busca)] : []),
      ]),
    );
  }
  const texto = (coluna: 'inscricaoEstadual' | 'inscricaoMunicipal' | 'pais' | 'cidade' | 'uf' | 'nome' | 'razaoSocial', v?: string) => {
    if (v) q = q.where(coluna, 'ilike', like(v));
  };
  texto('inscricaoEstadual', f.inscricaoEstadual);
  texto('inscricaoMunicipal', f.inscricaoMunicipal);
  texto('pais', f.pais);
  // Cidade: códigos IBGE separados por vírgula (lista do Mais filtros) ou parte do nome
  const ibges = f.cidade?.split(',').map((c) => c.trim()) ?? [];
  if (ibges.length && ibges.every((c) => /^\d{7}$/.test(c))) q = q.where('cidadeIbge', 'in', ibges.map(Number));
  else texto('cidade', f.cidade);
  // UF: uma ou várias separadas por vírgula ("SP,RJ")
  if (f.uf) {
    const ufs = f.uf.split(',').map((u) => u.trim().toUpperCase()).filter(Boolean);
    if (ufs.length) q = q.where(sql<string>`upper(uf)`, 'in', ufs);
  }
  texto('nome', f.nome);
  texto('razaoSocial', f.razaoSocial);
  if (f.documento) {
    const d = f.documento.replace(/\D/g, '');
    q = q.where('documento', 'ilike', like(d || f.documento));
  }
  if (f.codigo) q = q.where(sql<string>`codigo::text`, 'like', like(f.codigo.replace(/\D/g, '')));
  const TIPOS = ['juridica', 'fisica', 'estrangeira'];
  const tipos = f.tipo?.split(',').map((t) => t.trim()) ?? [];
  if (tipos.length && tipos.every((t) => TIPOS.includes(t))) q = q.where(sql<string>`tipo_pessoa::text`, 'in', tipos);
  else if (f.tipo) q = q.where(sql<string>`case tipo_pessoa when 'juridica' then 'Jurídica' when 'fisica' then 'Física' else 'Estrangeira' end`, 'ilike', like(f.tipo));
  return q;
}

/** Listagem paginada no servidor: { itens, total, pagina, limite, contagens: { ativo, inativo, todos } } */
export async function listarPessoas(trx: Trx, f: FiltroPessoas) {
  const base = filtrar(trx, f);
  const c = await base
    .select((eb) => [eb.fn.countAll<string>().as('todos'), sql<string>`count(*) filter (where ativo)`.as('ativo')])
    .executeTakeFirstOrThrow();
  const contagens = { todos: Number(c.todos), ativo: Number(c.ativo), inativo: Number(c.todos) - Number(c.ativo) };
  const consulta = f.situacao === 'todos' ? base : base.where('ativo', '=', f.situacao === 'ativo');
  const coluna = {
    codigo: sql`codigo`,
    nome: sql`lower(nome)`,
    documento: sql`documento`,
    email: sql`emails[1]`,
    telefone: sql`coalesce(nullif(telefone_celular, ''), telefone)`,
    situacao: sql`ativo`,
  }[f.ordem];
  const itens = await consulta
    .selectAll()
    .orderBy(f.direcao === 'asc' ? sql`${coluna} asc nulls last` : sql`${coluna} desc nulls last`)
    .orderBy('codigo')
    .limit(f.limite)
    .offset((f.pagina - 1) * f.limite)
    .execute();
  return { itens: itens.map(paraPessoa), total: contagens[f.situacao], pagina: f.pagina, limite: f.limite, contagens };
}

/** Vários cadastros pelo id (telas que só exibem o nome de quem está nos lançamentos) */
export async function pessoasPorIds(trx: Trx, ids: string[]) {
  if (!ids.length) return [];
  const itens = await trx.selectFrom('pessoas').selectAll().where('id', 'in', ids).execute();
  return itens.map(paraPessoa);
}

export async function obterPessoa(trx: Trx, id: string) {
  const p = await trx.selectFrom('pessoas').selectAll().where('id', '=', id).executeTakeFirst();
  if (!p) throw naoEncontrado('Cadastro não encontrado');
  return paraPessoa(p);
}

/** Colunas a gravar, com a cidade/UF oficiais do município escolhido (código IBGE) */
async function colunasConferidas(trx: Trx, dados: PessoaEntrada) {
  const c = colunas(dados);
  const m = await conferirMunicipio(trx, c.cidadeIbge);
  return m ? { ...c, cidade: m.nome, uf: m.uf } : c;
}

export async function criarPessoa(trx: Trx, dados: PessoaEntrada) {
  // tenant_id e codigo vêm do banco (contexto da transação + sequência do tenant)
  const p = await trx.insertInto('pessoas').values(await colunasConferidas(trx, dados)).returningAll().executeTakeFirstOrThrow();
  return paraPessoa(p);
}

export async function alterarPessoa(trx: Trx, id: string, dados: PessoaEntrada) {
  const p = await trx.updateTable('pessoas').set(await colunasConferidas(trx, dados)).where('id', '=', id).returningAll().executeTakeFirst();
  if (!p) throw naoEncontrado('Cadastro não encontrado');
  return paraPessoa(p);
}

export async function excluirPessoas(trx: Trx, ids: string[]) {
  // O cliente padrão da frente de caixa (ex.: CONSUMIDOR NÃO INFORMADO) não sai: toda venda de balcão usa ele
  const padrao = await trx
    .selectFrom('configuracaoPdv')
    .innerJoin('pessoas', 'pessoas.id', 'configuracaoPdv.clientePadraoId')
    .select('pessoas.nome')
    .where('configuracaoPdv.clientePadraoId', 'in', ids)
    .executeTakeFirst();
  if (padrao) throw requisicaoInvalida(`${padrao.nome} é o cliente padrão da frente de caixa: troque nas configurações do PDV antes de excluir`);
  const r = await trx.deleteFrom('pessoas').where('id', 'in', ids).executeTakeFirst();
  return Number(r.numDeletedRows);
}

/** Ativa ou inativa vários cadastros (ações em lote da lista) */
export async function alterarSituacaoPessoas(trx: Trx, ids: string[], ativo: boolean) {
  const r = await trx.updateTable('pessoas').set({ ativo }).where('id', 'in', ids).executeTakeFirst();
  return Number(r.numUpdatedRows);
}
