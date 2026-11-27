import { Router } from 'express';
import { sql } from 'kysely';
import { z } from 'zod';
import { exigirAdministrador } from '../../../core/auth/middleware.js';
import { pemDoCertificadoA1 } from '../../../core/certificado.js';
import { decifrar } from '../../../core/cifra.js';
import { conflito, ErroApi, naoEncontrado, requisicaoInvalida } from '../../../core/erros.js';
import { noTenant, validar, zData, zPaginacao, zUuid } from '../../../core/http.js';
import type { Trx } from '../../../db/contexto.js';
import { lerConfigNfse, opcaoSimples, type ConfigNfse } from './configuracao.js';
import { agoraBrasilia, cancelamentoAssinado, dpsAssinada, gerarDanfse, type Ambiente, type EntradaDps } from '@rinocode/fiscal';
import { chaveDaDps, consultarNfse, cripto, enviarDps, FalhaComunicacao, registrarEvento, type MensagemSefin, type Pem } from './sefin.js';

/**
 * /api/nfse — Notas fiscais de serviço (padrão nacional). A nota nasce como rascunho (POST /), é emitida
 * (POST /:id/emitir: numera a DPS, assina com o A1 da empresa e envia à Sefin Nacional) e pode ser cancelada
 * (POST /:id/cancelar). O ambiente (produção ou homologação) é o da configuração no momento da emissão; a lista
 * mostra o ambiente configurado. DELETE /homologacao apaga todas as notas de homologação (só o administrador).
 *
 * Emissão em três passos para não segurar transação durante a chamada externa: (1) numera e assina, marca
 * "processando"; (2) envia; (3) grava o retorno. Se a resposta se perder, a nota volta a rascunho com a DPS
 * guardada e a próxima emissão pergunta à Sefin se aquela DPS já virou NFS-e antes de enviar outra.
 */
export const nfseRotas = Router();

const SITUACOES = ['rascunho', 'processando', 'autorizada', 'rejeitada', 'cancelada'] as const;
type Situacao = (typeof SITUACOES)[number];
/** Emissão parada em "processando" há mais que isto (queda no meio): pode tentar de novo */
const PROCESSANDO_MS = 120_000;
const COMUNICACAO = 'COMUNICACAO';

const ambienteDe = (a: ConfigNfse['ambiente'] | undefined): Ambiente => (a === 'producao' ? 1 : 2);
const nomeAmbiente = (a: number) => (a === 1 ? 'producao' : 'homologacao');
const hojeBr = () => new Date().toLocaleDateString('en-CA', { timeZone: 'America/Sao_Paulo' });
const centavos = (v: number) => Math.round(v * 100) / 100;

/* ---------- O que o usuário preenche ---------- */

const zCodigo = (n: number, msg: string) => z.union([z.literal(''), z.string().regex(new RegExp(`^\\d{${n}}$`), msg)]).default('');
const zDados = z
  .object({
    servicoId: zUuid.nullish(),
    /** Município da prestação (IBGE); sem ele, o da empresa */
    localPrestacaoIbge: z.coerce.number().int().nullish(),
    cTribNac: zCodigo(6, 'Escolha o código de tributação nacional'),
    cTribMun: zCodigo(3, 'O código municipal tem 3 números'),
    cNBS: zCodigo(9, 'O código NBS tem 9 números'),
    descricao: z.string().trim().max(2000, 'Até 2.000 caracteres').default(''),
    valor: z.coerce.number().min(0, 'Não pode ser negativo').max(1e12).default(0).transform(centavos),
    descontoIncondicionado: z.coerce.number().min(0, 'Não pode ser negativo').default(0).transform(centavos),
    /** 1 = tributável; 2 = imunidade; 4 = não incidência */
    tribISSQN: z.enum(['1', '2', '4']).default('1'),
    tpImunidade: z.enum(['0', '1', '2', '3', '4', '5']).default('0'),
    issRetido: z.boolean().default(false),
    /** Alíquota do ISS (%); sem ela, a da configuração */
    aliquotaIss: z.coerce.number().min(0).max(5, 'Até 5%').nullish(),
    pedido: z.string().trim().max(60, 'Até 60 caracteres').default(''),
    infComplementares: z.string().trim().max(2000, 'Até 2.000 caracteres').default(''),
  })
  .strip();
type Dados = z.infer<typeof zDados>;

const zSalvar = z.object({
  id: zUuid.optional(),
  dataCompetencia: zData,
  clienteId: zUuid.nullish(),
  ordemServicoId: zUuid.nullish(),
  dados: zDados,
});

/* ---------- Leitura ---------- */

const COLUNAS = [
  'id', 'codigo', 'ambiente', 'situacao', 'serie', 'numeroDps', 'dataCompetencia', 'clienteId', 'clienteNome', 'ordemServicoId', 'valor', 'dados',
  'chaveAcesso', 'numeroNfse', 'dataEmissao', 'dataAutorizacao', 'mensagens', 'criadoEm', 'atualizadoEm',
] as const;

type Linha = {
  id: string; codigo: string; ambiente: number; situacao: Situacao; serie: string | null; numeroDps: string | null; dataCompetencia: string; clienteId: string | null;
  clienteNome: string; ordemServicoId: string | null; valor: string; dados: Record<string, unknown>; chaveAcesso: string | null; numeroNfse: string | null;
  dataEmissao: Date | null; dataAutorizacao: Date | null; mensagens: (MensagemSefin & { tipo?: 'erro' | 'alerta' })[]; criadoEm: Date; atualizadoEm: Date;
};

const paraNfse = (l: Linha) => ({
  id: l.id,
  codigo: Number(l.codigo),
  ambiente: nomeAmbiente(l.ambiente),
  situacao: l.situacao,
  serie: l.serie,
  numeroDps: l.numeroDps ? Number(l.numeroDps) : null,
  dataCompetencia: l.dataCompetencia,
  clienteId: l.clienteId,
  clienteNome: l.clienteNome,
  ordemServicoId: l.ordemServicoId,
  valor: Number(l.valor),
  dados: zDados.parse(l.dados ?? {}),
  chaveAcesso: l.chaveAcesso,
  numeroNfse: l.numeroNfse,
  dataEmissao: l.dataEmissao?.toISOString() ?? null,
  dataAutorizacao: l.dataAutorizacao?.toISOString() ?? null,
  mensagens: l.mensagens ?? [],
  criadoEm: l.criadoEm.toISOString(),
  atualizadoEm: l.atualizadoEm.toISOString(),
});

async function obterLinha(trx: Trx, id: string, travar = false) {
  let q = trx.selectFrom('nfse').select([...COLUNAS, 'xmlDps', 'xmlNfse']).where('id', '=', id);
  if (travar) q = q.forUpdate();
  const l = await q.executeTakeFirst();
  if (!l) throw naoEncontrado('Nota fiscal de serviço não encontrada');
  return l as unknown as Linha & { xmlDps: string | null; xmlNfse: string | null };
}
const obter = async (trx: Trx, id: string) => paraNfse(await obterLinha(trx, id));

/* ---------- Lista paginada ---------- */

const ABAS = ['todos', 'rascunho', 'autorizada', 'rejeitada', 'cancelada'] as const;
const zFiltro = zPaginacao.extend({
  aba: z.enum(ABAS).default('todos'),
  de: zData.optional(),
  ate: zData.optional(),
  busca: z.string().trim().max(100).optional(),
  /** Sem ele, o ambiente da configuração */
  ambiente: z.enum(['homologacao', 'producao']).optional(),
});
const escapar = (s: string) => `%${s.replace(/[%_\\]/g, (c) => `\\${c}`)}%`;

// GET /api/nfse?aba=&de=&ate=&busca=&pagina=1&limite=10
nfseRotas.get('/', async (req, res) => {
  const f = validar(zFiltro, req.query);
  res.json(
    await noTenant(req, async (trx) => {
      const config = await lerConfigNfse(trx);
      const ambiente: Ambiente = f.ambiente ? ambienteDe(f.ambiente) : ambienteDe(config?.ambiente);
      let base = trx.selectFrom('nfse').where('ambiente', '=', ambiente);
      if (f.de) base = base.where('dataCompetencia', '>=', f.de);
      if (f.ate) base = base.where('dataCompetencia', '<=', f.ate);
      if (f.busca) {
        const t = escapar(f.busca);
        base = base.where((eb) =>
          eb.or([eb('clienteNome', 'ilike', t), eb('numeroNfse', 'ilike', t), eb(sql<string>`numero_dps::text`, 'ilike', t), eb(sql<string>`dados->>'descricao'`, 'ilike', t)]),
        );
      }
      const porSituacao = await base.select(['situacao', sql<string>`count(*)`.as('n'), sql<string>`coalesce(sum(valor), 0)`.as('valor')]).groupBy('situacao').execute();
      const conta = (s: Situacao) => Number(porSituacao.find((x) => x.situacao === s)?.n ?? 0);
      // "Processando" aparece junto dos rascunhos (ainda não tem retorno)
      const contagens = {
        todos: porSituacao.reduce((t, x) => t + Number(x.n), 0),
        rascunho: conta('rascunho') + conta('processando'),
        autorizada: conta('autorizada'),
        rejeitada: conta('rejeitada'),
        cancelada: conta('cancelada'),
      };
      let q = base;
      if (f.aba === 'rascunho') q = q.where('situacao', 'in', ['rascunho', 'processando']);
      else if (f.aba !== 'todos') q = q.where('situacao', '=', f.aba);
      const linhas = await q
        .select(COLUNAS)
        .orderBy('dataCompetencia', 'desc')
        .orderBy('codigo', 'desc')
        .limit(f.limite)
        .offset((f.pagina - 1) * f.limite)
        .execute();
      return {
        ambiente: nomeAmbiente(ambiente),
        itens: (linhas as unknown as Linha[]).map(paraNfse),
        total: f.aba === 'todos' ? contagens.todos : contagens[f.aba],
        pagina: f.pagina,
        limite: f.limite,
        contagens,
        valorAutorizado: Number(porSituacao.find((x) => x.situacao === 'autorizada')?.valor ?? 0),
      };
    }),
  );
});

nfseRotas.get('/:id', async (req, res) => {
  const id = validar(zUuid, req.params.id);
  res.json(await noTenant(req, (trx) => obter(trx, id)));
});

/* ---------- Rascunho ---------- */

async function nomeDoCliente(trx: Trx, clienteId: string | null | undefined) {
  if (!clienteId) return '';
  const p = await trx.selectFrom('pessoas').select('nome').where('id', '=', clienteId).executeTakeFirst();
  if (!p) throw requisicaoInvalida('Cliente não encontrado', { clienteId: 'Escolha o cliente da lista' });
  return p.nome;
}

// POST /api/nfse — cria ou altera o rascunho (rejeitada também pode ser corrigida)
nfseRotas.post('/', async (req, res) => {
  const d = validar(zSalvar, req.body);
  res.json(
    await noTenant(req, async (trx) => {
      const clienteNome = await nomeDoCliente(trx, d.clienteId);
      const valores = {
        dataCompetencia: d.dataCompetencia,
        clienteId: d.clienteId ?? null,
        clienteNome,
        ordemServicoId: d.ordemServicoId ?? null,
        valor: d.dados.valor,
        dados: JSON.stringify(d.dados),
      };
      if (d.id) {
        const atual = await trx.selectFrom('nfse').select(['situacao']).where('id', '=', d.id).forUpdate().executeTakeFirst();
        if (atual) {
          if (atual.situacao !== 'rascunho' && atual.situacao !== 'rejeitada')
            throw conflito(atual.situacao === 'processando' ? 'A nota está sendo emitida: aguarde o retorno' : 'Nota já emitida não pode ser alterada');
          await trx.updateTable('nfse').set(valores).where('id', '=', d.id).execute();
          return obter(trx, d.id);
        }
      }
      const config = await lerConfigNfse(trx);
      const nova = await trx
        .insertInto('nfse')
        .values({ ...(d.id ? { id: d.id } : {}), ...valores, ambiente: ambienteDe(config?.ambiente) })
        .returning('id')
        .executeTakeFirstOrThrow();
      return obter(trx, nova.id);
    }),
  );
});

// DELETE /api/nfse/homologacao — apaga todas as notas de homologação (testes)
nfseRotas.delete('/homologacao', exigirAdministrador, async (req, res) => {
  res.json(
    await noTenant(req, async (trx) => {
      const r = await trx.deleteFrom('nfse').where('ambiente', '=', 2).executeTakeFirst();
      // A numeração de homologação recomeça (as DPS de teste não valem nada)
      const config = await lerConfigNfse(trx);
      if (config) await trx.updateTable('configuracaoNotas').set({ nfse: JSON.stringify({ ...config, ultimoNumeroHomologacao: '0' }) }).execute();
      return { excluidas: Number(r.numDeletedRows) };
    }),
  );
});

// DELETE /api/nfse/:id — só rascunho ou rejeitada (autorizada se cancela)
nfseRotas.delete('/:id', async (req, res) => {
  const id = validar(zUuid, req.params.id);
  await noTenant(req, async (trx) => {
    const l = await obterLinha(trx, id, true);
    if (l.situacao !== 'rascunho' && l.situacao !== 'rejeitada')
      throw conflito(l.situacao === 'processando' ? 'A nota está sendo emitida: aguarde o retorno' : 'Nota emitida não pode ser excluída: cancele a nota');
    await trx.deleteFrom('nfse').where('id', '=', id).execute();
  });
  res.status(204).end();
});

/* ---------- Emissão ---------- */

interface Contexto {
  pem: Pem;
  empresa: { documento: string; tipoPessoa: 'juridica' | 'fisica'; cidadeIbge: number; telefone: string; email: string; opSimpNac: 1 | 2 | 3 };
  config: ConfigNfse;
}

async function contexto(trx: Trx): Promise<Contexto> {
  const config = await lerConfigNfse(trx);
  if (!config) throw requisicaoInvalida('Configure a emissão de NFS-e (Configurações → Notas fiscais → Nota fiscal de serviço) antes de emitir');
  const c = await trx.selectFrom('certificadosDigitais').select(['pfxCifrado', 'senhaCifrada', 'validoAte']).executeTakeFirst();
  if (!c) throw requisicaoInvalida('Envie o certificado digital A1 da empresa (Configurações → Notas fiscais) para emitir NFS-e');
  if (c.validoAte.getTime() < Date.now()) throw requisicaoInvalida(`O certificado digital venceu em ${c.validoAte.toLocaleDateString('pt-BR')}. Envie um certificado válido.`);
  let pem: Pem;
  try {
    pem = pemDoCertificadoA1(Buffer.from(decifrar(c.pfxCifrado), 'base64'), decifrar(c.senhaCifrada));
  } catch {
    throw requisicaoInvalida('Não foi possível abrir o certificado digital. Envie o certificado de novo.');
  }
  const t = await trx.selectFrom('tenants').select(['documento', 'tipoPessoa', 'cidadeIbge', 'telefone', 'email', 'regime', 'optanteMei', 'vendeServico']).executeTakeFirstOrThrow();
  if (!t.vendeServico) throw requisicaoInvalida('Marque "Serviço" no que a empresa vende (Dados da empresa) para emitir NFS-e');
  if (!t.cidadeIbge) throw requisicaoInvalida('Informe a cidade da empresa (Dados da empresa): ela é o município emissor da NFS-e');
  const documento = t.documento.replace(/\D/g, '');
  if (documento.length !== 14 && documento.length !== 11) throw requisicaoInvalida('Informe o CNPJ da empresa (Dados da empresa) para emitir NFS-e');
  return {
    pem,
    config,
    empresa: { documento, tipoPessoa: t.tipoPessoa, cidadeIbge: t.cidadeIbge, telefone: t.telefone, email: t.email, opSimpNac: opcaoSimples(t) },
  };
}

/** Tomador copiado do cadastro do cliente (sem cliente = tomador não identificado) */
async function tomadorDe(trx: Trx, clienteId: string | null) {
  if (!clienteId) return undefined;
  const p = await trx
    .selectFrom('pessoas')
    .select(['tipoPessoa', 'documento', 'nome', 'razaoSocial', 'emails', 'telefone', 'telefoneCelular', 'inscricaoMunicipal', 'cep', 'logradouro', 'numero', 'complemento', 'bairro', 'cidadeIbge'])
    .where('id', '=', clienteId)
    .executeTakeFirst();
  if (!p) throw requisicaoInvalida('O cliente da nota não existe mais: escolha outro');
  if (p.tipoPessoa === 'estrangeira') throw requisicaoInvalida('Tomador estrangeiro ainda não é aceito na emissão de NFS-e pelo sistema');
  const doc = p.documento.replace(/\D/g, '');
  if (!doc) throw requisicaoInvalida(`Informe o ${p.tipoPessoa === 'juridica' ? 'CNPJ' : 'CPF'} do cliente "${p.nome}" no cadastro, ou emita sem cliente (tomador não identificado)`);
  const cep = p.cep.replace(/\D/g, '');
  const enderecoCompleto = !!p.cidadeIbge && cep.length === 8 && !!p.logradouro.trim() && !!p.bairro.trim();
  return {
    ...(p.tipoPessoa === 'juridica' ? { cnpj: doc } : { cpf: doc }),
    nome: (p.tipoPessoa === 'juridica' && p.razaoSocial.trim()) || p.nome,
    inscricaoMunicipal: p.inscricaoMunicipal,
    endereco: enderecoCompleto
      ? { cMun: String(p.cidadeIbge), cep, logradouro: p.logradouro, numero: p.numero, complemento: p.complemento, bairro: p.bairro }
      : undefined,
    fone: p.telefoneCelular || p.telefone,
    email: p.emails?.[0] ?? '',
  };
}

/** Confere o que a Sefin recusaria de cara (mensagem clara em vez do código de erro) */
function conferir(d: Dados, competencia: string, ctx: Contexto, tomador: Awaited<ReturnType<typeof tomadorDe>>) {
  const campos: Record<string, string> = {};
  if (!d.cTribNac && !ctx.config.cTribNac) campos['dados.cTribNac'] = 'Escolha o código de tributação nacional';
  if (!d.cNBS && !ctx.config.cNBS) campos['dados.cNBS'] = 'Escolha o item da NBS correspondente ao serviço prestado';
  if (!d.descricao) campos['dados.descricao'] = 'Descreva o serviço prestado';
  if (!(d.valor > 0)) campos['dados.valor'] = 'Informe o valor do serviço';
  if (d.descontoIncondicionado >= d.valor && d.valor > 0) campos['dados.descontoIncondicionado'] = 'O desconto tem de ser menor que o valor';
  if (competencia > hojeBr()) campos.dataCompetencia = 'A competência não pode ser depois de hoje';
  if (d.issRetido && d.tribISSQN === '1' && ctx.empresa.opSimpNac !== 2 && !tomador?.endereco)
    campos['dados.issRetido'] = 'Com o ISS retido, o cliente precisa de CPF/CNPJ e endereço completo (com cidade e CEP) no cadastro';
  if (Object.keys(campos).length) throw requisicaoInvalida(Object.values(campos)[0], campos);
}

function entradaDps(l: Linha, d: Dados, ctx: Contexto, ambiente: Ambiente, numero: number, dhEmi: string, tomador: Awaited<ReturnType<typeof tomadorDe>>): EntradaDps {
  const cfg = ctx.config;
  const e = ctx.empresa;
  return {
    ambiente,
    dhEmi,
    serie: cfg.serie,
    numero,
    competencia: l.dataCompetencia,
    municipioEmissor: String(e.cidadeIbge),
    prestador: {
      ...(e.documento.length === 14 ? { cnpj: e.documento } : { cpf: e.documento }),
      inscricaoMunicipal: cfg.inscricaoMunicipal,
      fone: e.telefone,
      email: e.email,
      opSimpNac: e.opSimpNac,
      regApTribSN: Number(cfg.regApTribSN) as 1 | 2 | 3,
      regEspTrib: Number(cfg.regEspTrib),
    },
    tomador,
    servico: {
      localPrestacao: String(d.localPrestacaoIbge || e.cidadeIbge),
      cTribNac: d.cTribNac || cfg.cTribNac,
      cTribMun: d.cTribNac ? d.cTribMun : d.cTribMun || cfg.cTribMun,
      cNBS: d.cNBS || cfg.cNBS,
      descricao: d.descricao,
      pedido: d.pedido,
      infComplementares: d.infComplementares,
    },
    valores: { servico: d.valor, descontoIncondicionado: d.descontoIncondicionado },
    iss: {
      tribISSQN: Number(d.tribISSQN) as 1 | 2 | 4,
      tpImunidade: Number(d.tpImunidade),
      tpRetISSQN: d.issRetido ? 2 : 1,
      aliquota: d.aliquotaIss ?? cfg.aliquotaIss,
    },
    tributosAproximados: { simples: cfg.tributosSimples, federal: cfg.tributosFederal, estadual: cfg.tributosEstadual, municipal: cfg.tributosMunicipal },
  };
}

/** Próximo número da DPS da série no ambiente (trava a configuração: uma numeração por vez) */
async function proximoNumero(trx: Trx, ambiente: Ambiente, serie: string) {
  await trx.selectFrom('configuracaoNotas').select('id').forUpdate().executeTakeFirstOrThrow();
  const config = (await lerConfigNfse(trx))!;
  const chave = ambiente === 1 ? 'ultimoNumeroProducao' : 'ultimoNumeroHomologacao';
  const usado = await trx
    .selectFrom('nfse')
    .select(sql<string>`coalesce(max(numero_dps), 0)`.as('m'))
    .where('ambiente', '=', ambiente)
    .where('serie', '=', serie)
    .executeTakeFirstOrThrow();
  const numero = Math.max(Number(config[chave] || 0), Number(usado.m)) + 1;
  await trx.updateTable('configuracaoNotas').set({ nfse: JSON.stringify({ ...config, [chave]: String(numero) }) }).execute();
  return numero;
}

/** Número da NFS-e, data de processamento e o dhEmi da DPS que a gerou (para conferir que é a nossa) */
function lerNfse(xml: string) {
  const tag = (t: string) => xml.match(new RegExp(`<${t}>([^<]*)</${t}>`))?.[1] ?? '';
  return { numero: tag('nNFSe'), dhProc: tag('dhProc'), dhEmiDps: tag('dhEmi') };
}

const dhEmiDe = (xmlDps: string | null) => xmlDps?.match(/<dhEmi>([^<]*)<\/dhEmi>/)?.[1] ?? '';
const comoMensagens = (lista: MensagemSefin[], tipo: 'erro' | 'alerta') => lista.map((m) => ({ ...m, tipo }));

async function gravarAutorizada(trx: Trx, id: string, chave: string, xml: string, alertas: MensagemSefin[]) {
  const n = lerNfse(xml);
  await trx
    .updateTable('nfse')
    .set({
      situacao: 'autorizada',
      chaveAcesso: chave,
      numeroNfse: n.numero || null,
      xmlNfse: xml,
      dataAutorizacao: n.dhProc ? new Date(n.dhProc) : new Date(),
      mensagens: JSON.stringify(comoMensagens(alertas, 'alerta')),
    })
    .where('id', '=', id)
    .execute();
}

/**
 * A DPS guardada (última tentativa) já virou NFS-e? Confere pela Sefin; se a NFS-e existe e foi gerada por
 * esta DPS (mesmo dhEmi), grava como autorizada. Devolve true se gravou.
 */
async function recuperarPelaDps(req: Parameters<typeof noTenant>[0], l: Linha & { xmlDps: string | null }, ambiente: Ambiente, pem: Pem, idDaDps: string) {
  const chave = await chaveDaDps(ambiente, pem, idDaDps);
  if (!chave) return 'nenhuma' as const;
  const xml = await consultarNfse(ambiente, pem, chave);
  if (!xml) return 'nenhuma' as const;
  if (lerNfse(xml).dhEmiDps !== dhEmiDe(l.xmlDps)) return 'outra' as const;
  await noTenant(req, (trx) => gravarAutorizada(trx, l.id, chave, xml, []));
  return 'nossa' as const;
}

// POST /api/nfse/:id/emitir
nfseRotas.post('/:id/emitir', async (req, res) => {
  const id = validar(zUuid, req.params.id);

  // 0) Tentativa anterior sem resposta: pergunta à Sefin se aquela DPS já virou NFS-e
  const antes = await noTenant(req, async (trx) => ({ l: await obterLinha(trx, id), ctx: await contexto(trx) }));
  if (antes.l.situacao === 'autorizada' || antes.l.situacao === 'cancelada') throw conflito('Esta nota já foi emitida');
  if (antes.l.situacao === 'processando' && Date.now() - antes.l.atualizadoEm.getTime() < PROCESSANDO_MS) throw conflito('A nota já está sendo emitida: aguarde o retorno');
  const pendente = antes.l.xmlDps && antes.l.numeroDps && (antes.l.situacao === 'processando' || antes.l.mensagens.some((m) => m.codigo === COMUNICACAO));
  if (pendente) {
    const ambiente = antes.l.ambiente as Ambiente;
    const idAnterior = antes.l.xmlDps!.match(/Id="(DPS[0-9A-Z]+)"/)?.[1] ?? '';
    if ((await recuperarPelaDps(req, antes.l, ambiente, antes.ctx.pem, idAnterior)) === 'nossa') return res.json(await noTenant(req, (trx) => obter(trx, id)));
  }

  // 1) Numera, monta e assina; marca "processando"
  const prep = await noTenant(req, async (trx) => {
    const l = await obterLinha(trx, id, true);
    if (l.situacao === 'autorizada' || l.situacao === 'cancelada') throw conflito('Esta nota já foi emitida');
    if (l.situacao === 'processando' && Date.now() - l.atualizadoEm.getTime() < PROCESSANDO_MS) throw conflito('A nota já está sendo emitida: aguarde o retorno');
    const ctx = await contexto(trx);
    const d = zDados.parse(l.dados ?? {});
    const tomador = await tomadorDe(trx, l.clienteId);
    conferir(d, l.dataCompetencia, ctx, tomador);
    // O ambiente é o da configuração agora; a numeração já usada continua se for o mesmo ambiente e série
    const ambiente = ambienteDe(ctx.config.ambiente);
    const mesmo = l.numeroDps && l.ambiente === ambiente && l.serie === ctx.config.serie;
    const numero = mesmo ? Number(l.numeroDps) : await proximoNumero(trx, ambiente, ctx.config.serie);
    const dhEmi = agoraBrasilia();
    const { id: idDaDps, xml } = dpsAssinada(entradaDps(l, d, ctx, ambiente, numero, dhEmi, tomador), ctx.pem, cripto);
    await trx
      .updateTable('nfse')
      .set({
        situacao: 'processando',
        ambiente,
        serie: ctx.config.serie,
        numeroDps: numero,
        clienteNome: tomador?.nome ?? l.clienteNome,
        valor: d.valor,
        xmlDps: xml,
        dataEmissao: new Date(),
        mensagens: '[]',
      })
      .where('id', '=', id)
      .execute();
    return { ambiente, pem: ctx.pem, xml, idDaDps, l: { ...l, xmlDps: xml } };
  });

  // 2) Envia
  let r: Awaited<ReturnType<typeof enviarDps>>;
  try {
    r = await enviarDps(prep.ambiente, prep.pem, prep.xml);
  } catch (e) {
    // Sem resposta: volta a rascunho com a DPS guardada (a próxima emissão confere antes de reenviar)
    const msg = e instanceof ErroApi ? e.message : 'Falha de comunicação com o Sistema Nacional NFS-e';
    await noTenant(req, (trx) =>
      trx
        .updateTable('nfse')
        .set({ situacao: 'rascunho', mensagens: JSON.stringify([{ codigo: e instanceof FalhaComunicacao ? COMUNICACAO : 'ERRO', descricao: msg, tipo: 'erro' }]) })
        .where('id', '=', id)
        .execute(),
    );
    throw e instanceof ErroApi ? e : new FalhaComunicacao(msg);
  }

  // 3) Grava o retorno
  if (r.autorizada) {
    await noTenant(req, (trx) => gravarAutorizada(trx, id, r.chave, r.xml, r.alertas));
    return res.json(await noTenant(req, (trx) => obter(trx, id)));
  }
  // Rejeitada: se a recusa foi por DPS repetida, pode ser nossa (resposta anterior perdida) ou de outro sistema
  const repetida = r.erros.some((m) => /DPS/i.test(m.descricao) && /(j[áa]|existe|duplic)/i.test(m.descricao));
  if (repetida) {
    const quem = await recuperarPelaDps(req, prep.l, prep.ambiente, prep.pem, prep.idDaDps).catch(() => 'nenhuma' as const);
    if (quem === 'nossa') return res.json(await noTenant(req, (trx) => obter(trx, id)));
    if (quem === 'outra') {
      await noTenant(req, (trx) =>
        trx
          .updateTable('nfse')
          .set({
            situacao: 'rejeitada',
            numeroDps: null,
            mensagens: JSON.stringify([
              ...comoMensagens(r.erros, 'erro'),
              { codigo: 'NUMERACAO', descricao: `O número de DPS ${prep.l.numeroDps ?? ''} da série ${prep.l.serie ?? ''} já foi usado por outra nota (emitida por outro sistema). Emita de novo: a nota recebe o próximo número.`, tipo: 'erro' },
            ]),
          })
          .where('id', '=', id)
          .execute(),
      );
      return res.json(await noTenant(req, (trx) => obter(trx, id)));
    }
  }
  await noTenant(req, (trx) => trx.updateTable('nfse').set({ situacao: 'rejeitada', mensagens: JSON.stringify(comoMensagens(r.erros, 'erro')) }).where('id', '=', id).execute());
  res.json(await noTenant(req, (trx) => obter(trx, id)));
});

/* ---------- Cancelamento ---------- */

const zCancelar = z.object({
  /** 1 = erro na emissão; 2 = serviço não prestado; 9 = outros */
  motivo: z.enum(['1', '2', '9']),
  justificativa: z.string().trim().min(15, 'Escreva a justificativa (de 15 a 255 caracteres)').max(255, 'Até 255 caracteres'),
});

// POST /api/nfse/:id/cancelar
nfseRotas.post('/:id/cancelar', async (req, res) => {
  const id = validar(zUuid, req.params.id);
  const b = validar(zCancelar, req.body);
  const prep = await noTenant(req, async (trx) => {
    const l = await obterLinha(trx, id);
    if (l.situacao !== 'autorizada' || !l.chaveAcesso) throw conflito('Só uma nota autorizada pode ser cancelada');
    const ctx = await contexto(trx);
    const doc = ctx.empresa.documento;
    const ambiente = l.ambiente as Ambiente;
    const { xml } = cancelamentoAssinado(
      { ambiente, dhEvento: agoraBrasilia(), ...(doc.length === 14 ? { cnpj: doc } : { cpf: doc }), chave: l.chaveAcesso, motivo: Number(b.motivo) as 1 | 2 | 9, justificativa: b.justificativa },
      ctx.pem,
      cripto,
    );
    return { ambiente, pem: ctx.pem, chave: l.chaveAcesso, xml };
  });
  const r = await registrarEvento(prep.ambiente, prep.pem, prep.chave, prep.xml);
  if (!r.registrado) {
    const m = r.erros[0];
    throw new ErroApi(422, `O cancelamento não foi aceito: ${m ? `${m.codigo ? `${m.codigo} — ` : ''}${m.descricao}${m.complemento ? ` (${m.complemento})` : ''}` : 'sem motivo informado'}`, 'cancelamento_recusado');
  }
  res.json(
    await noTenant(req, async (trx) => {
      await trx.updateTable('nfse').set({ situacao: 'cancelada', xmlCancelamento: r.xml }).where('id', '=', id).execute();
      return obter(trx, id);
    }),
  );
});

/* ---------- XML e DANFSe ---------- */

// GET /api/nfse/:id/xml — o XML da NFS-e (autorizada) ou da última DPS enviada
nfseRotas.get('/:id/xml', async (req, res) => {
  const id = validar(zUuid, req.params.id);
  const l = await noTenant(req, (trx) => obterLinha(trx, id));
  const xml = l.xmlNfse ?? l.xmlDps;
  if (!xml) throw naoEncontrado('Esta nota ainda não foi enviada: não há XML');
  const nome = l.chaveAcesso ? `NFSe-${l.chaveAcesso}` : `DPS-serie${l.serie ?? ''}-${l.numeroDps ?? ''}`;
  res.setHeader('Content-Disposition', `attachment; filename="${nome}.xml"`);
  res.type('application/xml').send(xml);
});

// GET /api/nfse/:id/danfse — DANFSe v2.0 gerado aqui a partir do XML autorizado (NT 008/2026: a API do ADN foi suspensa)
nfseRotas.get('/:id/danfse', async (req, res) => {
  const id = validar(zUuid, req.params.id);
  const { l, pdf } = await noTenant(req, async (trx) => {
    const l = await obterLinha(trx, id);
    if (!l.chaveAcesso || (l.situacao !== 'autorizada' && l.situacao !== 'cancelada')) throw conflito('O DANFSe existe só para nota autorizada');
    if (!l.xmlNfse) throw naoEncontrado('O XML desta NFS-e não está gravado');
    const pdf = await gerarDanfse(l.xmlNfse, {
      cancelada: l.situacao === 'cancelada',
      buscarMunicipios: async (codigos) => {
        if (!codigos.length) return new Map();
        const ms = await trx.selectFrom('municipios').select(['codigo', 'nome', 'uf']).where('codigo', 'in', codigos).execute();
        return new Map(ms.map((m) => [m.codigo, { nome: m.nome, uf: m.uf }]));
      },
    });
    return { l, pdf };
  });
  res.setHeader('Content-Disposition', `inline; filename="DANFSe-${l.numeroNfse || l.chaveAcesso}.pdf"`);
  res.type('application/pdf').send(Buffer.from(pdf));
});
