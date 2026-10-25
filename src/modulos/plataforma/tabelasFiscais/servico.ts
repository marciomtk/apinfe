import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import tls from 'node:tls';
import { sql } from 'kysely';
import { env } from '../../../config/env.js';
import { pemDoCertificadoA1 } from '../../../core/certificado.js';
import { decifrar } from '../../../core/cifra.js';
import { ErroApi, requisicaoInvalida } from '../../../core/erros.js';
import type { Trx } from '../../../db/contexto.js';
import type { TabelasFiscaisSincTabela } from '../../../db/esquema.js';

/*
 * Tabelas fiscais compartilhadas por todas as empresas, sincronizadas pelo /adm:
 *   IBPT       — carga tributária aproximada por UF (API pública, ~4 MB por estado)
 *   cClassTrib — classificação tributária do IBS/CBS, nacional (API da SVRS, pede certificado digital:
 *                usa o A1 de qualquer cliente ativo com certificado válido)
 *   SPED       — CFOP e CSTs (ICMS, IPI, PIS, COFINS), tabelas externas da Receita Federal (sem chave);
 *                o CSOSN é fixo (não existe no SPED) e vem da migração
 *   Municípios — códigos IBGE (API de localidades do próprio IBGE)
 *   CEST       — Convênio ICMS 142/18 (página do CONFAZ), conferido com a tabela COD_CEST do SPED Fiscal
 */

export const UFS = [
  'AC', 'AL', 'AM', 'AP', 'BA', 'CE', 'DF', 'ES', 'GO', 'MA', 'MG', 'MS', 'MT', 'PA',
  'PB', 'PE', 'PI', 'PR', 'RJ', 'RN', 'RO', 'RR', 'RS', 'SC', 'SE', 'SP', 'TO',
] as const;

const URL_IBPT = 'https://api-ibpt.seunegocionanuvem.com.br/api_ibpt_json.php';
const URL_CCLASSTRIB = 'https://cff.svrs.rs.gov.br/api/v1/consultas/classTrib';
const TEMPO_LIMITE = 120_000;
const LOTE = 1000;

type TabelaSinc = TabelasFiscaisSincTabela['tabela'];
type Abrir = <T>(fn: (trx: Trx) => Promise<T>) => Promise<T>;

/** Falha da fonte externa: vira 502 com a mensagem e fica gravada na situação da sincronização */
const falhaFonte = (mensagem: string) => new ErroApi(502, mensagem, 'fonte_indisponivel');

/** "dd/mm/aaaa" ou "aaaa-mm-dd[...]" → "aaaa-mm-dd" (ou null) */
function data(v: unknown): string | null {
  const s = String(v ?? '').trim();
  const br = /^(\d{2})\/(\d{2})\/(\d{4})/.exec(s);
  if (br) return `${br[3]}-${br[2]}-${br[1]}`;
  const iso = /^(\d{4}-\d{2}-\d{2})/.exec(s);
  return iso ? iso[1] : null;
}

function numero(v: unknown) {
  const n = Number(String(v ?? '0').replace(',', '.'));
  return Number.isFinite(n) ? n : 0;
}

/* =========================== Situação =========================== */

export async function situacao(trx: Trx) {
  const sinc = await trx.selectFrom('tabelasFiscaisSinc').selectAll().execute();
  const nomes = await trx
    .selectFrom('usuariosPlataforma')
    .select(['id', 'nome'])
    .where('id', 'in', [...new Set(sinc.map((s) => s.sincronizadoPor).filter((x): x is string => !!x)), '00000000-0000-0000-0000-000000000000'])
    .execute();
  const nome = (id: string | null) => nomes.find((n) => n.id === id)?.nome ?? '';
  const linha = (tabela: TabelaSinc, uf: string) => {
    const s = sinc.find((x) => x.tabela === tabela && x.uf === uf);
    return {
      versao: s?.versao ?? '',
      total: s?.total ?? 0,
      vigenciaFim: s?.vigenciaFim ?? null,
      sincronizadoEm: s?.sincronizadoEm ?? null,
      sincronizadoPor: nome(s?.sincronizadoPor ?? null),
      erro: s?.erro ?? '',
      erroEm: s?.erroEm ?? null,
      versaoData: s?.versaoData ?? null,
    };
  };
  const csosn = await trx.selectFrom('codigosFiscais').select((eb) => eb.fn.countAll<string>().as('n')).where('tabela', '=', 'csosn').executeTakeFirst();
  return {
    ibpt: UFS.map((uf) => ({ uf, ...linha('ibpt', uf) })),
    cclasstrib: linha('cclasstrib', ''),
    sped: TABELAS_SPED.map((d) => ({ tabela: d.tabela, nome: d.nome, ...linha(d.tabela, '') })),
    csosn: { total: Number(csosn?.n ?? 0) },
    municipios: linha('municipios', ''),
    cest: linha('cest', ''),
  };
}

async function gravarErro(abrir: Abrir, tabela: TabelaSinc, uf: string, mensagem: string) {
  await abrir((trx) =>
    trx
      .insertInto('tabelasFiscaisSinc')
      .values({ tabela, uf, erro: mensagem.slice(0, 500), erroEm: sql<Date>`now()` })
      .onConflict((oc) => oc.columns(['tabela', 'uf']).doUpdateSet({ erro: mensagem.slice(0, 500), erroEm: sql<Date>`now()` }))
      .execute(),
  ).catch((e) => console.error('Falha ao gravar o erro da sincronização:', e));
}

/** Log da sincronização (as tabelas fiscais não têm o log automático: são milhares de linhas) */
async function registrarLog(trx: Trx, usuarioId: string, entidade: string, descricao: string, depois: Record<string, unknown>) {
  const u = await trx.selectFrom('usuariosPlataforma').select(['nome', 'usuario']).where('id', '=', usuarioId).executeTakeFirst();
  await trx
    .insertInto('logs')
    .values({
      escopo: 'plataforma',
      tenantId: null,
      usuarioId,
      usuarioNome: u?.nome ?? '',
      usuarioLogin: u?.usuario ?? '',
      acao: 'alteracao',
      entidade,
      registroId: '',
      registroDescricao: descricao,
      depois: JSON.stringify(depois),
    })
    .execute();
}

/* =========================== IBPT =========================== */

interface ItemIbpt {
  codigo?: string;
  ex?: string | null;
  tipo?: string | number;
  descricao?: string;
  nacionalfederal?: string;
  importadosfederal?: string;
  estadual?: string;
  municipal?: string;
  vigenciainicio?: string;
  vigenciafim?: string;
  versao?: string;
  fonte?: string;
}

async function baixarIbpt(uf: string) {
  const url = `${env.IBPT_URL || URL_IBPT}?uf=${uf}`;
  let resp: Response;
  try {
    resp = await fetch(url, { signal: AbortSignal.timeout(TEMPO_LIMITE) });
  } catch (e) {
    throw falhaFonte(`Não foi possível acessar a API do IBPT (${e instanceof Error ? e.message : e})`);
  }
  if (!resp.ok) throw falhaFonte(`A API do IBPT respondeu ${resp.status} para ${uf}`);
  let json: { versao?: string; ncm?: ItemIbpt[] };
  try {
    json = (await resp.json()) as typeof json;
  } catch {
    throw falhaFonte(`A API do IBPT devolveu um conteúdo inválido para ${uf}`);
  }
  const itens = Array.isArray(json.ncm) ? json.ncm : [];
  if (!itens.length) throw falhaFonte(`A API do IBPT não devolveu itens para ${uf}`);

  // Chave (codigo, ex, tipo): a última ocorrência vale, para nunca violar a chave primária
  const linhas = new Map<string, ReturnType<typeof linhaIbpt>>();
  for (const i of itens) {
    const l = linhaIbpt(uf, i);
    if (l.codigo) linhas.set(`${l.codigo}|${l.ex}|${l.tipo}`, l);
  }
  return { versao: String(json.versao ?? '').slice(0, 20), linhas: [...linhas.values()] };
}

function linhaIbpt(uf: string, i: ItemIbpt) {
  return {
    uf,
    codigo: String(i.codigo ?? '').trim().slice(0, 20),
    ex: String(i.ex ?? '').trim().slice(0, 5),
    tipo: Number(i.tipo ?? 0) || 0,
    descricao: String(i.descricao ?? '').trim().slice(0, 1000),
    nacionalFederal: numero(i.nacionalfederal),
    importadosFederal: numero(i.importadosfederal),
    estadual: numero(i.estadual),
    municipal: numero(i.municipal),
    vigenciaInicio: data(i.vigenciainicio),
    vigenciaFim: data(i.vigenciafim),
    versao: String(i.versao ?? '').slice(0, 20),
    fonte: String(i.fonte ?? '').slice(0, 100),
  };
}

export async function sincronizarIbpt(abrir: Abrir, usuarioId: string, ufInformada: string) {
  const uf = ufInformada.toUpperCase();
  if (!(UFS as readonly string[]).includes(uf)) throw requisicaoInvalida('UF inválida');
  try {
    const { versao, linhas } = await baixarIbpt(uf);
    const vigenciaFim = linhas.map((l) => l.vigenciaFim).filter((v): v is string => !!v).sort().at(-1) ?? null;
    await abrir(async (trx) => {
      // A tabela nova torna a anterior obsoleta: apaga tudo do estado e grava de novo (mesma transação)
      await trx.deleteFrom('ibpt').where('uf', '=', uf).execute();
      for (let i = 0; i < linhas.length; i += LOTE) await trx.insertInto('ibpt').values(linhas.slice(i, i + LOTE)).execute();
      const sinc = { versao, total: linhas.length, vigenciaFim, sincronizadoEm: sql<Date>`now()`, sincronizadoPor: usuarioId, erro: '', erroEm: null };
      await trx
        .insertInto('tabelasFiscaisSinc')
        .values({ tabela: 'ibpt', uf, ...sinc })
        .onConflict((oc) => oc.columns(['tabela', 'uf']).doUpdateSet(sinc))
        .execute();
      await registrarLog(trx, usuarioId, 'ibpt', `Tabela IBPT - ${uf}`, { uf, versao, total: linhas.length, vigenciaFim });
    });
  } catch (e) {
    await gravarErro(abrir, 'ibpt', uf, e instanceof Error ? e.message : String(e));
    throw e;
  }
  return abrir(situacao);
}

/* =========================== cClassTrib =========================== */

interface ClassTribApi {
  cClassTrib?: string;
  DescricaoClassTrib?: string;
  pRedIBS?: number | string;
  pRedCBS?: number | string;
  TipoAliquota?: string;
  IndNFe?: number | boolean;
  IndNFCe?: number | boolean;
  InicioVigencia?: string;
  FimVigencia?: string;
  Link?: string;
  [k: string]: unknown;
}

interface CstApi {
  CST?: string;
  DescricaoCST?: string;
  classificacoesTributarias?: ClassTribApi[];
  [k: string]: unknown;
}

/** Certificado A1 válido de qualquer cliente ativo (a SVRS só exige um certificado ICP-Brasil para consultar) */
async function certificadoDeCliente(trx: Trx) {
  const lista = await trx
    .selectFrom('certificadosDigitais as c')
    .innerJoin('tenants as t', 't.id', 'c.empresaId')
    .select(['c.pfxCifrado', 'c.senhaCifrada'])
    .where('t.situacao', '=', 'ativo')
    .where('c.validoDe', '<=', sql<Date>`now()`)
    .where('c.validoAte', '>', sql<Date>`now() + interval '1 day'`)
    .orderBy('c.validoAte', 'desc')
    .execute();
  // O primeiro que abrir (senha conferida no envio; ainda assim, um arquivo com problema não trava a sincronização)
  for (const c of lista) {
    try {
      return pemDoCertificadoA1(Buffer.from(decifrar(c.pfxCifrado), 'base64'), decifrar(c.senhaCifrada));
    } catch {
      /* tenta o próximo */
    }
  }
  throw requisicaoInvalida('Nenhum cliente ativo tem um certificado digital A1 válido para consultar a cClassTrib');
}

function baixarComCertificado(url: string, pem: { key: string; cert: string }) {
  const u = new URL(url);
  const cliente = u.protocol === 'http:' ? http : https;
  return new Promise<string>((resolve, reject) => {
    const req = cliente.request(
      u,
      { method: 'GET', headers: { accept: 'application/json' }, timeout: TEMPO_LIMITE, ...(u.protocol === 'https:' ? pem : {}) },
      (res) => {
        const partes: Buffer[] = [];
        res.on('data', (p: Buffer) => partes.push(p));
        res.on('end', () => {
          const corpo = Buffer.concat(partes).toString('utf8');
          if ((res.statusCode ?? 0) >= 400) reject(falhaFonte(`A API da cClassTrib respondeu ${res.statusCode}`));
          else resolve(corpo);
        });
        res.on('error', reject);
      },
    );
    req.on('timeout', () => req.destroy(new Error('tempo esgotado')));
    req.on('error', (e) => reject(e instanceof ErroApi ? e : falhaFonte(`Não foi possível acessar a API da cClassTrib (${e.message})`)));
    req.end();
  });
}

const indicador = (v: unknown) => v === true || Number(v) === 1;

export async function sincronizarCclasstrib(abrir: Abrir, usuarioId: string) {
  try {
    const pem = await abrir(certificadoDeCliente);
    const corpo = await baixarComCertificado(env.CCLASSTRIB_URL || URL_CCLASSTRIB, pem);
    let csts: CstApi[];
    try {
      csts = JSON.parse(corpo) as CstApi[];
    } catch {
      throw falhaFonte('A API da cClassTrib devolveu um conteúdo inválido');
    }
    if (!Array.isArray(csts)) throw falhaFonte('A API da cClassTrib devolveu um conteúdo inválido');

    const linhas = new Map<string, { codigo: string; cst: string; descricaoCst: string; descricao: string; pRedIbs: number; pRedCbs: number; tipoAliquota: string; indNfe: boolean; indNfce: boolean; inicioVigencia: string | null; fimVigencia: string | null; link: string; dados: string }>();
    for (const cst of csts) {
      const { classificacoesTributarias, ...dadosCst } = cst;
      for (const c of classificacoesTributarias ?? []) {
        const codigo = String(c.cClassTrib ?? '').trim();
        if (!/^\d{6}$/.test(codigo)) continue;
        linhas.set(codigo, {
          codigo,
          cst: String(cst.CST ?? '').trim(),
          descricaoCst: String(cst.DescricaoCST ?? '').trim(),
          descricao: String(c.DescricaoClassTrib ?? '').trim(),
          pRedIbs: numero(c.pRedIBS),
          pRedCbs: numero(c.pRedCBS),
          tipoAliquota: String(c.TipoAliquota ?? '').trim(),
          indNfe: indicador(c.IndNFe),
          indNfce: indicador(c.IndNFCe),
          inicioVigencia: data(c.InicioVigencia),
          fimVigencia: data(c.FimVigencia),
          link: String(c.Link ?? '').trim(),
          dados: JSON.stringify({ ...c, cst: dadosCst }),
        });
      }
    }
    if (!linhas.size) throw falhaFonte('A API da cClassTrib não devolveu classificações');

    const total = linhas.size;
    await abrir(async (trx) => {
      // A tabela nova torna a anterior obsoleta: apaga tudo e grava de novo (mesma transação)
      await trx.deleteFrom('cclasstrib').execute();
      const todas = [...linhas.values()];
      for (let i = 0; i < todas.length; i += LOTE) await trx.insertInto('cclasstrib').values(todas.slice(i, i + LOTE)).execute();
      const sinc = { versao: '', total, vigenciaFim: null, sincronizadoEm: sql<Date>`now()`, sincronizadoPor: usuarioId, erro: '', erroEm: null };
      await trx
        .insertInto('tabelasFiscaisSinc')
        .values({ tabela: 'cclasstrib', uf: '', ...sinc })
        .onConflict((oc) => oc.columns(['tabela', 'uf']).doUpdateSet(sinc))
        .execute();
      await registrarLog(trx, usuarioId, 'cclasstrib', 'Tabela cClassTrib', { total, csts: csts.length });
    });
  } catch (e) {
    await gravarErro(abrir, 'cclasstrib', '', e instanceof Error ? e.message : String(e));
    throw e;
  }
  return abrir(situacao);
}

/* =========================== SPED (CFOP e CSTs) =========================== */

const URL_SPED = 'https://www.sped.fazenda.gov.br/spedtabelas';

type TabelaSped = 'cfop' | 'cst_icms' | 'cst_ipi' | 'cst_pis' | 'cst_cofins';
type Uso = 'entrada' | 'saida' | 'ambos';

/** PIS/COFINS: 01-49 saídas, 50-98 entradas, 99 outras operações (os dois sentidos) */
function usoPisCofins(c: string): Uso {
  const n = Number(c);
  return n === 99 ? 'ambos' : n < 50 ? 'saida' : 'entrada';
}

/**
 * Onde cada tabela fica no SPED (sistema + tipo; o id e a versão vêm da consulta de versões) e o sentido de uso
 * de cada código. CFOP: do SPED Contribuições, atualizado com mais frequência que o do SPED Fiscal.
 */
const TABELAS_SPED: { tabela: TabelaSped; nome: string; sistema: string; tipo: string; uso: (codigo: string) => Uso }[] = [
  { tabela: 'cfop', nome: 'CFOP', sistema: 'SpedPisCofins', tipo: 'SPEDPISCOFINS_CFOP', uso: (c) => ('123'.includes(c[0]) ? 'entrada' : 'saida') },
  { tabela: 'cst_icms', nome: 'CST ICMS', sistema: 'SpedFiscal', tipo: 'SIT_TRIB_ICMS', uso: () => 'ambos' },
  { tabela: 'cst_ipi', nome: 'CST IPI', sistema: 'SpedFiscal', tipo: 'SIT_TRIB_IPI', uso: (c) => (Number(c) < 50 ? 'entrada' : 'saida') },
  { tabela: 'cst_pis', nome: 'CST PIS', sistema: 'SpedPisCofins', tipo: 'SPEDPISCOFINS_CST_PIS', uso: usoPisCofins },
  { tabela: 'cst_cofins', nome: 'CST COFINS', sistema: 'SpedPisCofins', tipo: 'SPEDPISCOFINS_CST_COFINS', uso: usoPisCofins },
];

export const TODAS_TABELAS_SPED = TABELAS_SPED.map((d) => d.tabela);
export const ehTabelaSped = (t: string): t is TabelaSped => TABELAS_SPED.some((d) => d.tabela === t);

interface VersaoSped {
  id: string;
  tipo: string;
  versao: string;
  dtVersao: string;
  hash: string;
}

async function baixarSped(caminho: string) {
  let resp: Response;
  try {
    resp = await fetch(`${env.SPED_URL || URL_SPED}${caminho}`, { signal: AbortSignal.timeout(TEMPO_LIMITE) });
  } catch (e) {
    throw falhaFonte(`Não foi possível acessar o SPED (${e instanceof Error ? e.message : e})`);
  }
  if (!resp.ok) throw falhaFonte(`O SPED respondeu ${resp.status}`);
  return Buffer.from(await resp.arrayBuffer());
}

/** Versões das tabelas externas de um sistema do SPED (o metadado vem como XML escapado dentro do XML) */
async function versoesSped(sistema: string): Promise<VersaoSped[]> {
  const xml = (await baixarSped(`/WsConsulta/WsConsulta.asmx/consultarVersoesTabelasExternas?codigoSistema=${sistema}`)).toString('utf8');
  const meta = xml.replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&amp;/g, '&');
  const versoes: VersaoSped[] = [];
  for (const m of meta.matchAll(/<tabela\s([^>]*?)\/?>/g)) {
    const at = Object.fromEntries([...m[1].matchAll(/(\w+)="([^"]*)"/g)].map((a) => [a[1], a[2]]));
    if (at.id && at.tipo) versoes.push({ id: at.id, tipo: at.tipo, versao: at.versao ?? '', dtVersao: at.dtVersao ?? '', hash: (at.hash ?? '').toUpperCase() });
  }
  if (!versoes.length) throw falhaFonte(`O SPED não devolveu as versões das tabelas do ${sistema}`);
  return versoes;
}

/** "ddmmaaaa" → "aaaa-mm-dd" */
const dataSped = (v: string) => (/^\d{8}$/.test(v) ? `${v.slice(4, 8)}-${v.slice(2, 4)}-${v.slice(0, 2)}` : null);

/** Arquivo do SPED: 1ª linha "versão=…", depois "código|descrição|início|fim" (Windows-1252) */
function lerArquivoSped(conteudo: Buffer, d: (typeof TABELAS_SPED)[number]) {
  const linhas = new TextDecoder('windows-1252').decode(conteudo).split(/\r\n|\r|\n/).slice(1);
  const codigos = new Map<string, { tabela: TabelaSped; codigo: string; descricao: string; uso: Uso; vigenciaInicio: string; vigenciaFim: string | null }>();
  for (const l of linhas) {
    const [codigo = '', descricao = '', ini = '', fim = ''] = l.split('|').map((x) => x.trim());
    if (!/^\d{2,4}$/.test(codigo)) continue;
    const vigenciaInicio = dataSped(ini) ?? '1900-01-01';
    codigos.set(`${codigo}|${vigenciaInicio}`, { tabela: d.tabela, codigo, descricao: descricao.slice(0, 1000), uso: d.uso(codigo), vigenciaInicio, vigenciaFim: dataSped(fim) });
  }
  return [...codigos.values()];
}

/**
 * Sincroniza tabelas do SPED. `forcar` baixa mesmo que a versão (hash) seja a já gravada; sem ele, só as que mudaram.
 * Cada tabela baixada substitui toda a anterior. Devolve a situação e o que foi atualizado.
 */
export async function sincronizarSped(abrir: Abrir, usuarioId: string, tabelas: TabelaSped[], forcar: boolean) {
  const defs = TABELAS_SPED.filter((d) => tabelas.includes(d.tabela));
  const atualizadas: string[] = [];
  const falhas: string[] = [];
  const versoesPorSistema = new Map<string, Promise<VersaoSped[]>>();
  const gravadas = await abrir((trx) => trx.selectFrom('tabelasFiscaisSinc').select(['tabela', 'hash', 'total']).where('uf', '=', '').execute());

  for (const d of defs) {
    try {
      if (!versoesPorSistema.has(d.sistema)) versoesPorSistema.set(d.sistema, versoesSped(d.sistema));
      const v = (await versoesPorSistema.get(d.sistema)!).find((x) => x.tipo === d.tipo);
      if (!v) throw falhaFonte(`A tabela ${d.nome} não está mais no SPED (${d.sistema}/${d.tipo})`);
      const atual = gravadas.find((g) => g.tabela === d.tabela);
      if (!forcar && atual?.hash && atual.hash === v.hash && atual.total > 0) continue;

      const arquivo = await baixarSped(`/wsconsulta/obterTabela.ashx?idTabela=${v.id}&versao=${encodeURIComponent(v.versao)}`);
      if (v.hash && createHash('sha1').update(arquivo).digest('hex').toUpperCase() !== v.hash)
        throw falhaFonte(`O arquivo da tabela ${d.nome} veio diferente do publicado pelo SPED (hash não confere)`);
      const codigos = lerArquivoSped(arquivo, d);
      if (!codigos.length) throw falhaFonte(`O SPED não devolveu códigos para a tabela ${d.nome}`);

      await abrir(async (trx) => {
        // A tabela nova torna a anterior obsoleta: apaga tudo e grava de novo (mesma transação)
        await trx.deleteFrom('codigosFiscais').where('tabela', '=', d.tabela).execute();
        for (let i = 0; i < codigos.length; i += LOTE) await trx.insertInto('codigosFiscais').values(codigos.slice(i, i + LOTE)).execute();
        const sinc = {
          versao: v.versao,
          versaoData: /^\d{4}-\d{2}-\d{2}$/.test(v.dtVersao) ? v.dtVersao : null,
          hash: v.hash,
          total: codigos.length,
          vigenciaFim: null,
          sincronizadoEm: sql<Date>`now()`,
          sincronizadoPor: usuarioId,
          erro: '',
          erroEm: null,
        };
        await trx
          .insertInto('tabelasFiscaisSinc')
          .values({ tabela: d.tabela, uf: '', ...sinc })
          .onConflict((oc) => oc.columns(['tabela', 'uf']).doUpdateSet(sinc))
          .execute();
        await registrarLog(trx, usuarioId, 'codigos_fiscais', `Tabela ${d.nome}`, { tabela: d.tabela, versao: v.versao, total: codigos.length });
      });
      atualizadas.push(d.nome);
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      await gravarErro(abrir, d.tabela, '', msg);
      // Uma tabela só: o erro volta para a tela; várias: segue com as demais e informa as falhas
      if (defs.length === 1) throw e;
      falhas.push(`${d.nome}: ${msg}`);
    }
  }
  return { situacao: await abrir(situacao), atualizadas, falhas };
}

/* =========================== Municípios (IBGE) =========================== */

const URL_MUNICIPIOS = 'https://servicodados.ibge.gov.br/api/v1/localidades/municipios?view=nivelado';

/**
 * O servidor do IBGE não envia o certificado intermediário da Sectigo (cadeia incompleta) e o Node recusa a
 * conexão. Em vez de desligar a verificação, acrescentamos esse intermediário público (válido até 2036, emitido
 * pela raiz "Sectigo Public Server Authentication Root R46", já confiável no Node): a cadeia continua conferida.
 */
let agenteIbge: https.Agent | null = null;
function agenteDoIbge() {
  agenteIbge ??= new https.Agent({
    ca: [...tls.rootCertificates, readFileSync(new URL('../../../core/certificados/sectigo-public-server-authentication-ca-dv-r36.pem', import.meta.url), 'utf8')],
  });
  return agenteIbge;
}

/** Lista nivelada do IBGE (todos os municípios numa consulta); até 3 tentativas */
async function baixarMunicipiosIbge(): Promise<{ 'municipio-id'?: number; 'municipio-nome'?: string; 'UF-sigla'?: string }[]> {
  const url = new URL(env.MUNICIPIOS_URL || URL_MUNICIPIOS);
  const cliente = url.protocol === 'http:' ? http : https;
  let ultimoErro = '';
  for (let tentativa = 1; tentativa <= 3; tentativa++) {
    if (tentativa > 1) await new Promise((r) => setTimeout(r, env.MUNICIPIOS_URL ? 10 : 3000 * tentativa));
    try {
      const corpo = await new Promise<string>((ok, falha) => {
        const req = cliente.get(url, { timeout: TEMPO_LIMITE, ...(url.protocol === 'https:' && { agent: agenteDoIbge() }) }, (res) => {
          const partes: Buffer[] = [];
          res.on('data', (p: Buffer) => partes.push(p));
          res.on('end', () => ((res.statusCode ?? 0) >= 400 ? falha(new Error(`respondeu ${res.statusCode}`)) : ok(Buffer.concat(partes).toString('utf8'))));
          res.on('error', falha);
        });
        req.on('timeout', () => req.destroy(new Error('tempo esgotado')));
        req.on('error', falha);
      });
      const lista = JSON.parse(corpo);
      if (Array.isArray(lista) && lista.length) return lista;
      ultimoErro = 'veio vazia';
    } catch (err) {
      ultimoErro = err instanceof Error ? err.message : String(err);
    }
  }
  throw falhaFonte(`Não foi possível baixar a lista de municípios do IBGE (${ultimoErro})`);
}

/**
 * Baixa os municípios do IBGE e substitui a tabela inteira. Depois, completa o código IBGE dos
 * cadastros (empresas e pessoas) que ainda não têm, pelo nome da cidade + UF.
 */
export async function sincronizarMunicipios(abrir: Abrir, usuarioId: string) {
  try {
    const estados = await abrir((trx) => trx.selectFrom('estados').select(['codigo', 'sigla']).execute());
    const codigoUf = new Map(estados.map((e) => [e.sigla, e.codigo]));
    const linhas: { codigo: number; nome: string; uf: string }[] = [];
    for (const m of await baixarMunicipiosIbge()) {
      const codigo = Number(m['municipio-id']);
      const uf = String(m['UF-sigla'] ?? '');
      // O código IBGE do município começa pelo código da UF (ex.: 29 = BA)
      if (!Number.isInteger(codigo) || Math.floor(codigo / 100000) !== codigoUf.get(uf) || !m['municipio-nome']) continue;
      linhas.push({ codigo, nome: String(m['municipio-nome']).trim().toUpperCase(), uf });
    }
    if (linhas.length < 5000) throw falhaFonte(`A lista de municípios veio incompleta (${linhas.length})`);

    await abrir(async (trx) => {
      // A lista nova torna a anterior obsoleta: apaga tudo e grava de novo (mesma transação)
      await trx.deleteFrom('municipios').execute();
      for (let i = 0; i < linhas.length; i += LOTE) await trx.insertInto('municipios').values(linhas.slice(i, i + LOTE)).onConflict((oc) => oc.column('codigo').doNothing()).execute();
      // Cadastros sem código: pelo nome da cidade + UF (sem diferenciar maiúsculas)
      for (const tabela of ['tenants', 'pessoas'] as const)
        await sql`update ${sql.table(tabela)} t set cidade_ibge = m.codigo
          from municipios m where t.cidade_ibge is null and t.cidade <> '' and m.uf = upper(t.uf) and m.nome = upper(trim(t.cidade))`.execute(trx);
      const sinc = { versao: '', total: linhas.length, vigenciaFim: null, sincronizadoEm: sql<Date>`now()`, sincronizadoPor: usuarioId, erro: '', erroEm: null };
      await trx
        .insertInto('tabelasFiscaisSinc')
        .values({ tabela: 'municipios', uf: '', ...sinc })
        .onConflict((oc) => oc.columns(['tabela', 'uf']).doUpdateSet(sinc))
        .execute();
      await registrarLog(trx, usuarioId, 'municipios', 'Tabela de municípios (IBGE)', { total: linhas.length });
    });
  } catch (e) {
    await gravarErro(abrir, 'municipios', '', e instanceof Error ? e.message : String(e));
    throw e;
  }
  return abrir(situacao);
}

/* =========================== CEST (Convênio ICMS 142/18) =========================== */

const URL_CEST = 'https://www.confaz.fazenda.gov.br/legislacao/convenios/2018/CV142_18';

/** Entidades HTML com nome que aparecem nos textos do CONFAZ (as numéricas são decodificadas à parte) */
const ENTIDADES: Record<string, string> = {
  amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ', ordm: 'º', ordf: 'ª', deg: '°', ndash: '–', mdash: '—',
  ldquo: '“', rdquo: '”', lsquo: '‘', rsquo: '’', ccedil: 'ç', atilde: 'ã', otilde: 'õ', aacute: 'á', eacute: 'é', iacute: 'í',
  oacute: 'ó', uacute: 'ú', acirc: 'â', ecirc: 'ê', ocirc: 'ô', agrave: 'à', uuml: 'ü',
};

/** Texto de um trecho de HTML: sem tags, com as entidades decodificadas e os espaços normalizados */
function textoHtml(trecho: string) {
  return trecho
    .replace(/<[^>]+>/g, ' ')
    .replace(/&#x([0-9a-f]+);/gi, (_, h: string) => String.fromCodePoint(parseInt(h, 16)))
    .replace(/&#(\d+);/g, (_, d: string) => String.fromCodePoint(Number(d)))
    .replace(/&([a-z]+);/gi, (m, n: string) => {
      const c = ENTIDADES[n.toLowerCase()];
      // &Ccedil; → Ç (a maiúscula vem da primeira letra do nome)
      return c === undefined ? m : n[0] === n[0].toUpperCase() ? c.toUpperCase() : c;
    })
    .replace(/\s+/g, ' ')
    .trim();
}

interface LinhaCest {
  codigo: string;
  segmento: string;
  descricao: string;
  ncms: string[];
}

/**
 * Lê os anexos do convênio (uma página com todas as tabelas ITEM | CEST | NCM/SH | DESCRIÇÃO). Na página
 * consolidada, a redação vigente vem no estilo normal e as redações anteriores logo abaixo, em verde
 * ("Redação original/anterior…"): estas são ignoradas. Item vigente com a descrição "REVOGADO" sai da tabela.
 * Um CEST pode ocupar várias linhas (uma por NCM): os NCM são somados. O segmento é o subtítulo do anexo.
 */
export function lerConvenioCest(pagina: string) {
  const cest = new Map<string, LinhaCest>();
  const revogados = new Set<string>();
  let segmento = '';
  for (const m of pagina.matchAll(/<p[^>]*class="A6-1Subtitulo"[^>]*>([\s\S]*?)<\/p>|<tr[\s\S]*?<\/tr>/g)) {
    if (m[1] !== undefined) {
      segmento = textoHtml(m[1]);
      continue;
    }
    const tr = m[0];
    const celulas = [...tr.matchAll(/<td[\s\S]*?<\/td>/g)].map((c) => textoHtml(c[0]));
    if (celulas.length < 4 || !/^\d{2}\.\d{3}\.\d{2}$/.test(celulas[1])) continue;
    // Redação anterior (verde): só histórico
    if (/Tabela[a-z]*verde/.test(tr)) continue;
    const codigo = celulas[1];
    const descricao = celulas[3].slice(0, 2000);
    if (/^REVOGAD/i.test(descricao)) {
      revogados.add(codigo);
      continue;
    }
    const linha = cest.get(codigo) ?? { codigo, segmento: segmento.slice(0, 200), descricao, ncms: [] };
    for (const n of celulas[2].match(/\d{4}(?:\.\d{1,2}){0,2}/g) ?? []) {
      const digitos = n.replace(/\D/g, '');
      if (!linha.ncms.includes(digitos)) linha.ncms.push(digitos);
    }
    cest.set(codigo, linha);
  }
  return { linhas: [...cest.values()], revogados: [...revogados].filter((c) => !cest.has(c)) };
}

/** Códigos vigentes na tabela COD_CEST do SPED Fiscal (para conferir a leitura do convênio) e a versão dela */
async function cestDoSped() {
  const v = (await versoesSped('SpedFiscal')).find((x) => x.tipo === 'COD_CEST');
  if (!v) throw falhaFonte('A tabela COD_CEST não está mais no SPED Fiscal');
  const arquivo = await baixarSped(`/wsconsulta/obterTabela.ashx?idTabela=${v.id}&versao=${encodeURIComponent(v.versao)}`);
  const vigentes = new Set<string>();
  for (const l of new TextDecoder('windows-1252').decode(arquivo).split(/\r\n|\r|\n/).slice(1)) {
    const [codigo = '', , , fim = ''] = l.split('|').map((x) => x.trim());
    if (/^\d{7}$/.test(codigo) && !fim) vigentes.add(`${codigo.slice(0, 2)}.${codigo.slice(2, 5)}.${codigo.slice(5)}`);
  }
  return { versao: v.versao, versaoData: /^\d{4}-\d{2}-\d{2}$/.test(v.dtVersao) ? v.dtVersao : null, vigentes };
}

/**
 * Baixa o Convênio ICMS 142/18 do CONFAZ, confere com o COD_CEST do SPED e substitui a tabela de CEST.
 * Se a leitura deixar de fora mais de 2% dos códigos vigentes no SPED, o layout da página mudou: falha e mantém a anterior.
 */
export async function sincronizarCest(abrir: Abrir, usuarioId: string) {
  try {
    let resp: Response;
    try {
      resp = await fetch(env.CEST_URL || URL_CEST, { signal: AbortSignal.timeout(TEMPO_LIMITE), headers: { 'User-Agent': 'Mozilla/5.0 (RinocodeERP)' } });
    } catch (e) {
      throw falhaFonte(`Não foi possível acessar o site do CONFAZ (${e instanceof Error ? e.message : e})`);
    }
    if (!resp.ok) throw falhaFonte(`O site do CONFAZ respondeu ${resp.status}`);
    const { linhas } = lerConvenioCest(await resp.text());
    if (!linhas.length) throw falhaFonte('Não foram encontrados CEST na página do Convênio ICMS 142/18 (o layout do site do CONFAZ pode ter mudado)');

    const sped = await cestDoSped();
    const lidos = new Set(linhas.map((l) => l.codigo));
    const faltando = [...sped.vigentes].filter((c) => !lidos.has(c));
    if (faltando.length > sped.vigentes.size * 0.02)
      throw falhaFonte(
        `A leitura do convênio deixou de fora ${faltando.length} CEST vigentes no SPED (ex.: ${faltando.slice(0, 3).join(', ')}): o layout do site do CONFAZ pode ter mudado`,
      );

    const registros = linhas.map((l) => ({ ...l, noSped: !sped.vigentes.has(l.codigo) }));
    await abrir(async (trx) => {
      // A tabela nova torna a anterior obsoleta: apaga tudo e grava de novo (mesma transação)
      await trx.deleteFrom('cest').execute();
      for (let i = 0; i < registros.length; i += LOTE) await trx.insertInto('cest').values(registros.slice(i, i + LOTE)).execute();
      const sinc = {
        versao: sped.versao ? `SPED v${sped.versao}` : '',
        versaoData: sped.versaoData,
        total: registros.length,
        vigenciaFim: null,
        sincronizadoEm: sql<Date>`now()`,
        sincronizadoPor: usuarioId,
        erro: '',
        erroEm: null,
      };
      await trx
        .insertInto('tabelasFiscaisSinc')
        .values({ tabela: 'cest', uf: '', ...sinc })
        .onConflict((oc) => oc.columns(['tabela', 'uf']).doUpdateSet(sinc))
        .execute();
      await registrarLog(trx, usuarioId, 'cest', 'Tabela CEST (Convênio ICMS 142/18)', {
        total: registros.length,
        foraDoSped: registros.filter((r) => r.noSped).map((r) => r.codigo),
        faltandoNoConvenio: faltando,
      });
    });
  } catch (e) {
    await gravarErro(abrir, 'cest', '', e instanceof Error ? e.message : String(e));
    throw e;
  }
  return abrir(situacao);
}
