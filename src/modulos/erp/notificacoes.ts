import { Router } from 'express';
import { sql } from 'kysely';
import type { Trx } from '../../db/contexto.js';
import { naoAutenticado } from '../../core/erros.js';
import { noTenant } from '../../core/http.js';
import { podeOperar, type UsuarioCaixa } from './caixa/caixa.js';

/*
 * /api/notificacoes — só o resumo que o sino do ERP precisa (o front monta os textos), lido do banco.
 * Não consulta serviços externos (ex.: a Cora): o sino chama a cada poucos minutos.
 */

const HORAS_CAIXA_ABERTO = 24;
const DIAS_AVISO_MENSALIDADE = 5;
const n = (v: unknown) => Number(v ?? 0);
const r2 = (v: number) => Math.round(v * 100) / 100;

type Item = { quantidade?: number; valorUnitario?: number };
/** Total da OS a partir dos dados (mesmo cálculo do front: itens − desconto em valor ou %) */
function totalOs(d: Record<string, unknown>) {
  const soma = (l: unknown) => (Array.isArray(l) ? (l as Item[]).reduce((t, i) => t + n(i.quantidade) * n(i.valorUnitario), 0) : 0);
  const bruto = soma(d.servicos) + soma(d.produtos);
  const desconto = d.descontoTipo === 'percentual' ? (bruto * n(d.desconto)) / 100 : n(d.desconto);
  return r2(bruto - desconto);
}

export async function resumoNotificacoes(trx: Trx, u: UsuarioCaixa) {
  // Caixas abertos há mais de 24 h (só os que o usuário pode operar)
  const abertos = await trx
    .selectFrom('caixaSessoes as s')
    .innerJoin('contasFinanceiras as c', 'c.id', 's.contaId')
    .leftJoin('usuarios as ua', 'ua.id', 's.abertaPor')
    .select(['s.id', 's.contaId', 'c.nome as caixa', 's.abertaEm', 'ua.nome as abertaPor'])
    .where('s.fechadaEm', 'is', null)
    .where('s.abertaEm', '<', sql<Date>`now() - make_interval(hours => ${HORAS_CAIXA_ABERTO}::int)`)
    .orderBy('s.abertaEm')
    .execute();
  const caixasAbertos = [];
  for (const s of abertos) if (await podeOperar(trx, s.contaId, u)) caixasAbertos.push({ sessaoId: s.id, contaId: s.contaId, caixa: s.caixa, abertaEm: s.abertaEm, abertaPor: s.abertaPor ?? '' });

  // Ordens de serviço em aberto: quantidade, valor e a mais antiga
  const os = await trx.selectFrom('ordensServico').select(['dataInicio', 'dados']).where('situacao', '=', 'aberta').execute();
  const osAbertas = os.length
    ? { quantidade: os.length, valor: r2(os.reduce((t, o) => t + totalOs(o.dados), 0)), maisAntiga: os.reduce((m, o) => (o.dataInicio < m ? o.dataInicio : m), os[0].dataInicio) }
    : null;

  // Mensalidades do plano que vencem em até 5 dias (ou já venceram)
  const mensalidades = (
    await trx
      .selectFrom('cobrancas')
      .select(['id', 'codigo', 'valor', 'vencimento', 'situacao'])
      .where('situacao', 'in', ['aberto', 'atrasado'])
      .where('vencimento', '<=', sql<string>`((now() at time zone 'America/Sao_Paulo')::date + ${DIAS_AVISO_MENSALIDADE}::int)`)
      .orderBy('vencimento')
      .execute()
  ).map((c) => ({ id: c.id, codigo: Number(c.codigo), valor: n(c.valor), vencimento: c.vencimento, situacao: c.situacao }));

  const hoje = (await sql<{ d: string }>`select ((now() at time zone 'America/Sao_Paulo')::date)::text as d`.execute(trx)).rows[0].d;
  return { hoje, caixasAbertos, osAbertas, mensalidades };
}

export const notificacoesRotas = Router();

// GET /api/notificacoes → { hoje, caixasAbertos, osAbertas, mensalidades }
notificacoesRotas.get('/', async (req, res) => {
  const u = req.usuario;
  if (!u || u.escopo !== 'tenant') throw naoAutenticado();
  res.json(await noTenant(req, (trx) => resumoNotificacoes(trx, { id: u.id, perfil: u.perfil })));
});
