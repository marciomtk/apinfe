import {
  agoraBrasiliaNfe,
  autorizada,
  codigoNumericoAleatorio,
  denegada,
  montarNfeProc,
  nfceAssinada,
  qrCodeNfce,
  trocarQrCode,
  type Ambiente,
  type EntradaNfce,
  type ProtocoloNfe,
  type Uf,
} from '@rinocode/fiscal';
import { criptoNode } from '@rinocode/fiscal/node';
import { sql } from 'kysely';
import { conflito, ErroApi, naoEncontrado } from '../../../core/erros.js';
import { comPlataforma, comTenant, type Trx } from '../../../db/contexto.js';
import { conferirEmissao, contextoNfce, itensFiscais, pagamentosFiscais, totalNfce, zDadosNfce, type ContextoNfce } from './montagem.js';
import { FalhaSefaz, marcarSefazFora, marcarSefazNoAr, sefazForaDoAr, sefazNfce, traduzirSefaz } from './sefaz.js';

/*
 * Emissão da NFC-e, em três passos para não segurar transação durante a chamada à SEFAZ:
 *  (1) numera (série online da configuração), monta e assina; marca "processando";
 *  (2) envia (lote de 1, síncrono);
 *  (3) grava o retorno.
 * SEFAZ fora do ar (sem resposta, 108/109) → CONTINGÊNCIA OFF-LINE: mesma série e número, tpEmis 9 (outra chave), QR
 * Code assinado; a nota já vale para o consumidor e a transmissão em segundo plano envia quando a SEFAZ voltar.
 * Duplicidade (204: a mesma chave já existe; 539: o número existe com outra chave) → consulta a chave existente: se é
 * a nossa (resposta anterior perdida, ou a tentativa online que ficou sem resposta), adota a autorização.
 * UF que recuse o QR Code 3 (407) → troca pelo 2 (com o CSC, se configurado) e reenvia, sem assinar de novo.
 * Nada aqui mexe no estoque ou no financeiro: isso é da venda.
 */

export type SituacaoNfce = 'rascunho' | 'processando' | 'autorizada' | 'rejeitada' | 'contingencia' | 'cancelada' | 'denegada' | 'inutilizada';
export interface Mensagem {
  codigo: string;
  descricao: string;
  tipo: 'erro' | 'alerta' | 'info';
}

/** Emissão parada em "processando" há mais que isto (queda no meio): pode tentar de novo / o segundo plano resolve */
export const PROCESSANDO_MS = 2 * 60_000;
export const COMUNICACAO = 'COMUNICACAO';
const JUSTIFICATIVA_CONTINGENCIA = 'SEFAZ sem resposta ou fora do ar no momento da emissao';

export const COLUNAS_NFCE = [
  'id', 'codigo', 'vendaId', 'pdvInstaladoId', 'ambiente', 'situacao', 'serie', 'numero', 'codigoNumerico', 'tpEmis', 'chaveAcesso', 'chaveOnline',
  'clienteId', 'clienteNome', 'documentoConsumidor', 'total', 'dados', 'protocolo', 'qrCode', 'urlChave', 'dataEmissao', 'dataAutorizacao',
  'contingenciaEm', 'justificativaContingencia', 'tentativas', 'proximaTentativaEm', 'mensagens', 'criadoEm', 'atualizadoEm',
] as const;

export type LinhaNfce = {
  id: string; codigo: string; vendaId: string | null; pdvInstaladoId: string | null; ambiente: number; situacao: SituacaoNfce; serie: number | null; numero: string | null;
  codigoNumerico: string | null; tpEmis: number; chaveAcesso: string | null; chaveOnline: string | null; clienteId: string | null; clienteNome: string;
  documentoConsumidor: string; total: string; dados: unknown; protocolo: string | null; qrCode: string | null; urlChave: string | null; dataEmissao: Date | null;
  dataAutorizacao: Date | null; contingenciaEm: Date | null; justificativaContingencia: string | null; tentativas: number; proximaTentativaEm: Date | null;
  mensagens: Mensagem[]; criadoEm: Date; atualizadoEm: Date;
};
type LinhaCompleta = LinhaNfce & { xml: string | null; xmlOnline: string | null; xmlAutorizado: string | null };

export async function linhaNfce(trx: Trx, id: string, travar = false): Promise<LinhaCompleta> {
  let q = trx.selectFrom('nfce').select([...COLUNAS_NFCE, 'xml', 'xmlOnline', 'xmlAutorizado']).where('id', '=', id);
  if (travar) q = q.forUpdate();
  const l = await q.executeTakeFirst();
  if (!l) throw naoEncontrado('NFC-e não encontrada');
  return l as unknown as LinhaCompleta;
}

const msg = (codigo: string, descricao: string, tipo: Mensagem['tipo'] = 'erro'): Mensagem => ({ codigo, descricao, tipo });
const comoMensagem = (r: { cStat: string; xMotivo: string }, tipo: Mensagem['tipo'] = 'erro') => msg(r.cStat, r.xMotivo, tipo);

/* ---------- Numeração da série online ---------- */

/** Próximo número da série no ambiente (trava a configuração: uma numeração por vez na empresa) */
async function proximoNumero(trx: Trx, ambiente: Ambiente, serie: number) {
  const c = await trx.selectFrom('configuracaoNotas').select(['nfce']).forUpdate().executeTakeFirstOrThrow();
  const config = (c.nfce ?? {}) as Record<string, string>;
  const campo = ambiente === 1 ? 'ultimoNumero' : 'ultimoNumeroHomologacao';
  const usado = await trx
    .selectFrom('nfce')
    .select(sql<string>`coalesce(max(numero), 0)`.as('m'))
    .where('ambiente', '=', ambiente)
    .where('serie', '=', serie)
    .where('pdvInstaladoId', 'is', null)
    .executeTakeFirstOrThrow();
  // Produção continua do último número informado (empresa que já emitia por outro sistema)
  const numero = Math.max(Number(config[campo] || 0), Number(usado.m)) + 1;
  await trx.updateTable('configuracaoNotas').set({ nfce: JSON.stringify({ ...config, [campo]: String(numero) }) }).execute();
  return numero;
}

/* ---------- Montagem ---------- */

interface Montada {
  ambiente: Ambiente;
  uf: Uf;
  ctx: ContextoNfce;
  entrada: EntradaNfce;
  assinada: ReturnType<typeof nfceAssinada>;
}

/** Monta e assina a NFC-e da linha (numerando se preciso); `contingencia` = off-line */
async function montar(trx: Trx, l: LinhaCompleta, contingencia: { dhCont: string } | null): Promise<Montada> {
  const ctx = await contextoNfce(trx);
  const d = zDadosNfce.parse(l.dados ?? {});
  const { itens, erros } = await itensFiscais(trx, d, ctx);
  conferirEmissao(d, erros);
  const pagamentos = await pagamentosFiscais(trx, d);
  const ambiente = ctx.ambiente;
  const serie = Number(ctx.config.serie);
  // O número já usado continua se for o mesmo ambiente e série (rejeitada corrigida, contingência)
  const mesmo = l.numero && l.ambiente === ambiente && l.serie === serie;
  const numero = mesmo ? Number(l.numero) : await proximoNumero(trx, ambiente, serie);
  const codigoNumerico = mesmo && l.codigoNumerico ? l.codigoNumerico : codigoNumericoAleatorio(numero);
  const venda = l.vendaId ? await trx.selectFrom('vendasPdv').select('numero').where('id', '=', l.vendaId).executeTakeFirst() : undefined;
  const doc = l.documentoConsumidor;
  const entrada: EntradaNfce = {
    ambiente,
    serie,
    numero,
    codigoNumerico,
    dhEmi: agoraBrasiliaNfe(),
    ...(contingencia && { contingencia: { dhCont: contingencia.dhCont, justificativa: JUSTIFICATIVA_CONTINGENCIA } }),
    emitente: ctx.emitente,
    ...(doc && { destinatario: { ...(doc.length === 14 ? { cnpj: doc } : { cpf: doc }), nome: l.clienteNome || undefined } }),
    itens,
    pagamentos,
    informacoesComplementares: [venda ? `Venda nº ${venda.numero}` : '', d.observacao].filter(Boolean).join(' - ') || undefined,
    ...(process.env.RESP_TECNICO_CNPJ && {
      responsavelTecnico: {
        cnpj: process.env.RESP_TECNICO_CNPJ,
        contato: process.env.RESP_TECNICO_CONTATO ?? '',
        email: process.env.RESP_TECNICO_EMAIL ?? '',
        fone: process.env.RESP_TECNICO_FONE ?? '',
      },
    }),
  };
  const assinada = nfceAssinada(entrada, ctx.pem, criptoNode);
  return { ambiente, uf: ctx.uf, ctx, entrada, assinada };
}

const valoresMontada = (m: Montada) => ({
  ambiente: m.ambiente,
  serie: m.entrada.serie,
  numero: m.entrada.numero,
  codigoNumerico: m.assinada.codigoNumerico,
  tpEmis: m.assinada.tpEmis,
  chaveAcesso: m.assinada.chave,
  total: m.assinada.totais.vNF,
  xml: m.assinada.xml,
  qrCode: m.assinada.qrCode,
  urlChave: m.assinada.urlChave,
  dataEmissao: new Date(m.entrada.dhEmi),
});

/* ---------- Gravação dos resultados ---------- */

async function gravarAutorizada(tenantId: string, usuarioId: string | undefined, id: string, xmlNfe: string, p: ProtocoloNfe, extra: Record<string, unknown> = {}) {
  await comTenant(tenantId, usuarioId, (trx) =>
    trx
      .updateTable('nfce')
      .set({
        situacao: denegada(p.cStat) ? 'denegada' : 'autorizada',
        xml: xmlNfe,
        xmlAutorizado: montarNfeProc(xmlNfe, p.xml),
        protocolo: p.nProt || null,
        dataAutorizacao: p.dhRecbto ? new Date(p.dhRecbto) : new Date(),
        proximaTentativaEm: null,
        mensagens: JSON.stringify(denegada(p.cStat) ? [comoMensagem(p)] : p.cStat === '150' ? [comoMensagem(p, 'alerta')] : []),
        ...extra,
      })
      .where('id', '=', id)
      .execute(),
  );
}

/** Vai para a contingência off-line: mesma série e número, nova chave (tpEmis 9), QR Code assinado */
async function entrarContingencia(tenantId: string, usuarioId: string | undefined, id: string, motivo: string) {
  await comTenant(tenantId, usuarioId, async (trx) => {
    const l = await linhaNfce(trx, id, true);
    if (l.situacao !== 'processando') return;
    const dhCont = agoraBrasiliaNfe();
    const m = await montar(trx, l, { dhCont });
    await trx
      .updateTable('nfce')
      .set({
        ...valoresMontada(m),
        situacao: 'contingencia',
        // A tentativa online que ficou sem resposta (se foi autorizada, a contingência adota)
        chaveOnline: l.tpEmis === 1 ? l.chaveAcesso : l.chaveOnline,
        xmlOnline: l.tpEmis === 1 ? l.xml : l.xmlOnline,
        contingenciaEm: new Date(dhCont),
        justificativaContingencia: JUSTIFICATIVA_CONTINGENCIA,
        tentativas: 0,
        proximaTentativaEm: new Date(Date.now() + 60_000),
        mensagens: JSON.stringify([msg(COMUNICACAO, `Emitida em contingência off-line: ${motivo}. Será transmitida automaticamente quando a SEFAZ responder.`, 'alerta')]),
      })
      .where('id', '=', id)
      .execute();
  });
}

const chaveDoMotivo = (xMotivo: string) => xMotivo.match(/chNFe:?\s*(\d{44})/i)?.[1];

/**
 * Trata o retorno do envio de `xmlEnviado` (a NFC-e gravada em `l`). Devolve 'contingencia' se a SEFAZ não
 * processou (a chamadora decide: entrar em contingência ou tentar de novo depois).
 */
async function aplicarRetorno(
  tenantId: string,
  usuarioId: string | undefined,
  l: LinhaCompleta,
  m: { ambiente: Ambiente; uf: Uf; ctx: ContextoNfce },
  xmlEnviado: string,
  r: Awaited<ReturnType<ReturnType<typeof sefazNfce>['autorizar']>>,
  jaTrocouQr = false,
): Promise<'ok' | 'contingencia'> {
  const sefaz = sefazNfce(m.uf);
  marcarSefazNoAr(m.uf, m.ambiente);
  // Serviço paralisado: igual a sem resposta
  if (!r.protocolo && ['108', '109'].includes(r.lote.cStat)) return 'contingencia';
  const p = r.protocolo;
  if (p && (autorizada(p.cStat) || denegada(p.cStat))) {
    await gravarAutorizada(tenantId, usuarioId, l.id, xmlEnviado, p);
    return 'ok';
  }
  // UF que não aceita o QR Code 3: troca pelo 2 (precisa do CSC) e reenvia
  if (p?.cStat === '407' && !jaTrocouQr && m.ctx.csc) {
    const digest = xmlEnviado.match(/<DigestValue>([^<]+)</)?.[1] ?? '';
    const chave = l.chaveAcesso!;
    const dhEmi = xmlEnviado.match(/<dhEmi>([^<]+)</)?.[1] ?? '';
    const vNF = Number(xmlEnviado.match(/<vNF>([^<]+)</)?.[1] ?? 0);
    const destCpf = xmlEnviado.match(/<dest><CPF>(\d+)</)?.[1];
    const destCnpj = xmlEnviado.match(/<dest><CNPJ>(\d+)</)?.[1];
    const q = qrCodeNfce(
      { chave, ambiente: m.ambiente, uf: m.uf, dhEmi, vNF, tpEmis: l.tpEmis, digestValue: digest, destinatario: destCpf ? { cpf: destCpf } : destCnpj ? { cnpj: destCnpj } : undefined },
      { versao: 2, csc: m.ctx.csc },
      m.ctx.pem,
      criptoNode,
    );
    const novo = trocarQrCode(xmlEnviado, q);
    await comTenant(tenantId, usuarioId, (trx) => trx.updateTable('nfce').set({ xml: novo, qrCode: q.qrCode, urlChave: q.urlChave }).where('id', '=', l.id).execute());
    const r2 = await traduzirSefaz(() => sefaz.autorizar(m.ambiente, m.ctx.pem, novo));
    return aplicarRetorno(tenantId, usuarioId, { ...l, xml: novo }, m, novo, r2, true);
  }
  // Duplicidade: a chave (204) ou o número (539) já existem na SEFAZ — se for a nossa, adota
  if (p && (p.cStat === '204' || p.cStat === '539')) {
    const existente = chaveDoMotivo(p.xMotivo) ?? (p.cStat === '204' ? l.chaveAcesso : null);
    if (existente) {
      const c = await traduzirSefaz(() => sefaz.consultar(m.ambiente, m.ctx.pem, existente)).catch(() => null);
      const nossoXml = existente === l.chaveAcesso ? xmlEnviado : existente === l.chaveOnline ? l.xmlOnline : null;
      if (c?.protocolo && autorizada(c.protocolo.cStat) && nossoXml) {
        await gravarAutorizada(tenantId, usuarioId, l.id, nossoXml, c.protocolo, {
          chaveAcesso: existente,
          tpEmis: existente === l.chaveOnline ? 1 : l.tpEmis,
          ...(existente === l.chaveOnline && { qrCode: nossoXml.match(/<qrCode>([^<]+)</)?.[1] ?? null }),
        });
        return 'ok';
      }
    }
    // O número foi usado por outra nota (outro sistema): a próxima emissão recebe outro número
    await comTenant(tenantId, usuarioId, (trx) =>
      trx
        .updateTable('nfce')
        .set({
          situacao: 'rejeitada',
          numero: null,
          serie: null,
          codigoNumerico: null,
          chaveAcesso: null,
          proximaTentativaEm: null,
          mensagens: JSON.stringify([
            comoMensagem(p),
            msg('NUMERACAO', `O número ${l.numero} da série ${l.serie} já foi usado por outra NFC-e (emitida por outro sistema?). Emita de novo: a nota recebe o próximo número.`),
          ]),
        })
        .where('id', '=', l.id)
        .execute(),
    );
    return 'ok';
  }
  // Rejeitada (lote inteiro ou a nota): a nota volta para correção, com o mesmo número
  const motivo = p ?? r.lote;
  await comTenant(tenantId, usuarioId, (trx) =>
    trx
      .updateTable('nfce')
      .set({
        situacao: 'rejeitada',
        proximaTentativaEm: null,
        mensagens: JSON.stringify([
          comoMensagem(motivo),
          ...(l.tpEmis === 9 ? [msg('CONTINGENCIA', 'Esta NFC-e foi emitida em contingência e a SEFAZ a rejeitou: corrija e emita de novo (o número continua o mesmo).')] : []),
        ]),
      })
      .where('id', '=', l.id)
      .execute(),
  );
  return 'ok';
}

/* ---------- Emitir ---------- */

export async function emitirNfce(tenantId: string, usuarioId: string | undefined, id: string) {
  // 0) Tentativa online anterior sem resposta: confere pela chave antes de montar outra
  const antes = await comTenant(tenantId, usuarioId, (trx) => linhaNfce(trx, id), true);
  conferirPodeEmitir(antes);
  const semResposta = antes.chaveAcesso && antes.xml && antes.tpEmis === 1 && (antes.situacao === 'processando' || antes.mensagens.some((x) => x.codigo === COMUNICACAO));
  if (semResposta) {
    const r = await recuperarPelaChave(tenantId, usuarioId, antes);
    if (r === 'autorizada') return;
  }

  // 1) Numera, monta e assina; marca "processando" (ou já contingência, com a SEFAZ sabidamente fora)
  const prep = await comTenant(tenantId, usuarioId, async (trx) => {
    const l = await linhaNfce(trx, id, true);
    conferirPodeEmitir(l);
    const ctx = await contextoNfce(trx);
    const fora = sefazForaDoAr(ctx.uf, ctx.ambiente);
    const dhCont = agoraBrasiliaNfe();
    const m = await montar(trx, l, fora ? { dhCont } : null);
    await trx
      .updateTable('nfce')
      .set({
        ...valoresMontada(m),
        situacao: fora ? 'contingencia' : 'processando',
        tentativas: 0,
        // Marca de "travada": passado este tempo, o segundo plano confere (queda no meio da emissão)
        proximaTentativaEm: new Date(Date.now() + (fora ? 60_000 : PROCESSANDO_MS)),
        mensagens: JSON.stringify(fora ? [msg(COMUNICACAO, 'Emitida em contingência off-line: a SEFAZ está fora do ar. Será transmitida automaticamente quando voltar.', 'alerta')] : []),
        ...(fora && { contingenciaEm: new Date(dhCont), justificativaContingencia: JUSTIFICATIVA_CONTINGENCIA, chaveOnline: null, xmlOnline: null }),
      })
      .where('id', '=', id)
      .execute();
    return { m, fora, l: { ...l, ...valoresMontada(m), total: String(m.assinada.totais.vNF), numero: String(m.entrada.numero) } as LinhaCompleta };
  });
  if (prep.fora) return;

  // 2) Envia
  const sefaz = sefazNfce(prep.m.uf);
  let r;
  try {
    r = await traduzirSefaz(() => sefaz.autorizar(prep.m.ambiente, prep.m.ctx.pem, prep.m.assinada.xml));
  } catch (e) {
    if (e instanceof FalhaSefaz) {
      marcarSefazFora(prep.m.uf, prep.m.ambiente);
      await entrarContingencia(tenantId, usuarioId, id, e.message);
      return;
    }
    // Certificado recusado etc.: volta a rascunho com o motivo (a chave fica para conferir antes de reenviar)
    await comTenant(tenantId, usuarioId, (trx) =>
      trx
        .updateTable('nfce')
        .set({ situacao: 'rascunho', proximaTentativaEm: null, mensagens: JSON.stringify([msg(e instanceof ErroApi ? e.codigo : 'ERRO', (e as Error).message)]) })
        .where('id', '=', id)
        .execute(),
    );
    throw e;
  }

  // 3) Grava o retorno
  const res = await aplicarRetorno(tenantId, usuarioId, prep.l, prep.m, prep.m.assinada.xml, r);
  if (res === 'contingencia') {
    marcarSefazFora(prep.m.uf, prep.m.ambiente);
    await entrarContingencia(tenantId, usuarioId, id, `${r.lote.cStat} ${r.lote.xMotivo}`);
  }
}

function conferirPodeEmitir(l: LinhaNfce) {
  if (l.situacao === 'autorizada' || l.situacao === 'denegada') throw conflito('Esta NFC-e já foi emitida');
  if (l.situacao === 'cancelada' || l.situacao === 'inutilizada') throw conflito(`Esta NFC-e está ${l.situacao}`);
  if (l.situacao === 'contingencia') throw conflito('Esta NFC-e já foi emitida em contingência: ela será transmitida automaticamente');
  if (l.situacao === 'processando' && Date.now() - l.atualizadoEm.getTime() < PROCESSANDO_MS) throw conflito('A NFC-e já está sendo emitida: aguarde o retorno');
}

/** A tentativa online gravada já foi autorizada? (consulta pela chave) */
async function recuperarPelaChave(tenantId: string, usuarioId: string | undefined, l: LinhaCompleta): Promise<'autorizada' | 'nao' | 'sem-resposta'> {
  const ctx = await comTenant(tenantId, usuarioId, (trx) => contextoNfce(trx), true);
  const ambiente = l.ambiente as Ambiente;
  try {
    const c = await traduzirSefaz(() => sefazNfce(ctx.uf).consultar(ambiente, ctx.pem, l.chaveAcesso!));
    marcarSefazNoAr(ctx.uf, ambiente);
    if (c.protocolo && (autorizada(c.protocolo.cStat) || denegada(c.protocolo.cStat))) {
      await gravarAutorizada(tenantId, usuarioId, l.id, l.xml!, c.protocolo);
      return 'autorizada';
    }
    return 'nao';
  } catch (e) {
    if (e instanceof FalhaSefaz) {
      marcarSefazFora(ctx.uf, ambiente);
      return 'sem-resposta';
    }
    throw e;
  }
}

/* ---------- Transmissão em segundo plano ---------- */

/** Espera entre tentativas da contingência: 1, 2, 4… até 30 minutos */
const espera = (tentativas: number) => Math.min(30, 2 ** tentativas) * 60_000;

/** Transmite as NFC-e da empresa em contingência e resolve as emissões interrompidas; devolve quantas tratou */
export async function transmitirPendentesNfce(tenantId: string) {
  // Reserva (com SKIP LOCKED) para outra instância da API não pegar as mesmas
  const ids = await comTenant(tenantId, undefined, async (trx) => {
    const linhas = await trx
      .selectFrom('nfce')
      .select(['id'])
      .where('situacao', 'in', ['contingencia', 'processando'])
      .where('proximaTentativaEm', '<=', sql<Date>`now()`)
      .orderBy('proximaTentativaEm')
      .limit(20)
      .forUpdate()
      .skipLocked()
      .execute();
    if (linhas.length)
      await trx
        .updateTable('nfce')
        .set({ proximaTentativaEm: sql<Date>`now() + interval '5 minutes'` })
        .where('id', 'in', linhas.map((x) => x.id))
        .execute();
    return linhas.map((x) => x.id);
  });
  for (const id of ids) {
    try {
      await transmitirUma(tenantId, id);
    } catch (e) {
      console.error(`NFC-e ${id}: falha na transmissão em segundo plano`, e);
    }
  }
  return ids.length;
}

async function transmitirUma(tenantId: string, id: string) {
  const l = await comTenant(tenantId, undefined, (trx) => linhaNfce(trx, id), true);
  if (l.situacao === 'processando') {
    // Emissão interrompida: se a online foi autorizada, adota; senão (ou sem resposta), vai para a contingência
    const r = await recuperarPelaChave(tenantId, undefined, l);
    if (r !== 'autorizada') await entrarContingencia(tenantId, undefined, id, r === 'sem-resposta' ? 'a SEFAZ não respondeu' : 'a emissão foi interrompida');
    return;
  }
  if (l.situacao !== 'contingencia' || !l.xml) return;
  const ctx = await comTenant(tenantId, undefined, (trx) => contextoNfce(trx), true);
  const ambiente = l.ambiente as Ambiente;
  let r;
  try {
    r = await traduzirSefaz(() => sefazNfce(ctx.uf).autorizar(ambiente, ctx.pem, l.xml!));
  } catch (e) {
    if (!(e instanceof FalhaSefaz)) throw e;
    marcarSefazFora(ctx.uf, ambiente);
    await adiar(tenantId, l, e.message);
    return;
  }
  const res = await aplicarRetorno(tenantId, undefined, l, { ambiente, uf: ctx.uf, ctx }, l.xml, r);
  if (res === 'contingencia') await adiar(tenantId, l, `${r.lote.cStat} ${r.lote.xMotivo}`);
}

async function adiar(tenantId: string, l: LinhaNfce, motivo: string) {
  const tentativas = l.tentativas + 1;
  await comTenant(tenantId, undefined, (trx) =>
    trx
      .updateTable('nfce')
      .set({
        tentativas,
        proximaTentativaEm: new Date(Date.now() + espera(tentativas)),
        mensagens: JSON.stringify([msg(COMUNICACAO, `Em contingência: transmissão pendente (${tentativas}ª tentativa sem sucesso: ${motivo}).`, 'alerta')]),
      })
      .where('id', '=', l.id)
      .execute(),
  );
}

/** Todas as empresas com NFC-e pendente vencida (o laço do servidor chama a cada minuto) */
export async function transmitirPendentesTodas() {
  const tenants = await comPlataforma(undefined, (trx) =>
    trx
      .selectFrom('nfce')
      .select('tenantId')
      .distinct()
      .where('situacao', 'in', ['contingencia', 'processando'])
      .where('proximaTentativaEm', '<=', sql<Date>`now()`)
      .execute(),
  );
  let n = 0;
  for (const t of tenants) n += await transmitirPendentesNfce(t.tenantId).catch((e) => (console.error('NFC-e: transmissão em segundo plano', e), 0));
  return n;
}

let laco: NodeJS.Timeout | undefined;
/** Liga a transmissão em segundo plano (NFCE_SEGUNDO_PLANO=off desliga) */
export function iniciarTransmissaoNfce(intervaloMs = 60_000) {
  if (laco || process.env.NFCE_SEGUNDO_PLANO === 'off') return;
  let rodando = false;
  laco = setInterval(() => {
    if (rodando) return;
    rodando = true;
    transmitirPendentesTodas()
      .catch((e) => console.error('NFC-e: transmissão em segundo plano', e))
      .finally(() => (rodando = false));
  }, intervaloMs);
  laco.unref();
}

/* ---------- Cancelamento e inutilização ---------- */

export async function cancelarNfce(tenantId: string, usuarioId: string | undefined, id: string, justificativa: string) {
  const { l, ctx } = await comTenant(tenantId, usuarioId, async (trx) => ({ l: await linhaNfce(trx, id), ctx: await contextoNfce(trx) }), true);
  if (l.situacao === 'contingencia') throw conflito('A NFC-e em contingência ainda não foi autorizada: aguarde a transmissão para cancelar');
  if (l.situacao !== 'autorizada' || !l.chaveAcesso || !l.protocolo) throw conflito('Só uma NFC-e autorizada pode ser cancelada');
  const r = await traduzirSefaz(() =>
    sefazNfce(ctx.uf).cancelar(l.ambiente as Ambiente, ctx.pem, { chave: l.chaveAcesso!, cnpj: ctx.emitente.cnpj, protocolo: l.protocolo!, justificativa }),
  );
  if (!r.registrado) throw new ErroApi(422, `O cancelamento não foi aceito: ${r.cStat} — ${r.xMotivo}`, 'cancelamento_recusado');
  await comTenant(tenantId, usuarioId, (trx) =>
    trx
      .updateTable('nfce')
      .set({ situacao: 'cancelada', xmlCancelamento: r.xml ?? null, mensagens: JSON.stringify(r.cStat === '155' ? [msg(r.cStat, r.xMotivo, 'alerta')] : []) })
      .where('id', '=', id)
      .execute(),
  );
}

export async function inutilizarNfce(tenantId: string, usuarioId: string | undefined, id: string, justificativa: string) {
  const { l, ctx } = await comTenant(tenantId, usuarioId, async (trx) => ({ l: await linhaNfce(trx, id), ctx: await contextoNfce(trx) }), true);
  if (l.situacao !== 'rejeitada' || !l.numero || l.serie === null) throw conflito('Só se inutiliza o número de uma NFC-e rejeitada');
  const ano = l.dataEmissao ? Number(l.dataEmissao.toISOString().slice(0, 4)) : new Date().getFullYear();
  const r = await traduzirSefaz(() =>
    sefazNfce(ctx.uf).inutilizar(l.ambiente as Ambiente, ctx.pem, { cnpj: ctx.emitente.cnpj, serie: l.serie!, inicio: Number(l.numero), fim: Number(l.numero), justificativa, ano }),
  );
  if (!r.homologada) throw new ErroApi(422, `A inutilização não foi aceita: ${r.cStat} — ${r.xMotivo}`, 'inutilizacao_recusada');
  await comTenant(tenantId, usuarioId, (trx) =>
    trx.updateTable('nfce').set({ situacao: 'inutilizada', xmlInutilizacao: r.xml ?? null, mensagens: '[]' }).where('id', '=', id).execute(),
  );
}

export { totalNfce };
