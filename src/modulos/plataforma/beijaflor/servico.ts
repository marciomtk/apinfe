import { z } from 'zod';
import { comPlataforma, type Trx } from '../../../db/contexto.js';
import type { LogAutomacao } from '../../../db/esquema.js';
import { cifrar, decifrar } from '../../../core/cifra.js';
import { conflito, ErroApi, requisicaoInvalida } from '../../../core/erros.js';
import { PainelBeijaflor, type ClienteRevenda } from './cliente.js';

/**
 * Renovação Beija-Flor: no painel de revenda, os clientes "Ativa" com validade no dia 20 do mês atual
 * passam a valer até o dia 20 do mês seguinte. Roda pelo botão (/adm) ou agendada uma vez por mês.
 * Datas e horas sempre no horário de Brasília.
 */
const DIA_VALIDADE = 20;
const PAUSA_ENTRE_CLIENTES = 300;

/* ---------- Datas (horário de Brasília) ---------- */

function agoraBrasilia(d = new Date()) {
  const p = Object.fromEntries(
    new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Sao_Paulo', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' })
      .formatToParts(d)
      .map((x) => [x.type, x.value]),
  );
  return { ano: Number(p.year), mes: Number(p.month), dia: Number(p.day), hora: `${p.hour}:${p.minute}` };
}

const dd = (n: number) => String(n).padStart(2, '0');
const mesChave = (ano: number, mes: number) => `${ano}-${dd(mes)}`;
const horaAgora = () => new Date().toLocaleTimeString('pt-BR', { timeZone: 'America/Sao_Paulo' });

/** Validade que será renovada (dia 20 deste mês) e a nova (dia 20 do mês seguinte), em dd/mm/aaaa */
export function datasDaRenovacao(d = new Date()) {
  const { ano, mes } = agoraBrasilia(d);
  const [anoSeg, mesSeg] = mes === 12 ? [ano + 1, 1] : [ano, mes + 1];
  return { alvo: `${dd(DIA_VALIDADE)}/${dd(mes)}/${ano}`, nova: `${dd(DIA_VALIDADE)}/${dd(mesSeg)}/${anoSeg}` };
}

/** O momento agendado deste mês já passou? */
function jaPassouNoMes(dia: number, hora: string, d = new Date()) {
  const a = agoraBrasilia(d);
  return a.dia > dia || (a.dia === dia && a.hora >= hora);
}

/* ---------- Configuração ---------- */

export const zConfig = z.object({
  usuario: z.string().trim().min(1, 'Informe o usuário').max(120),
  /** Vazio = mantém a senha salva */
  senha: z.string().max(200).optional().default(''),
  agendamentoAtivo: z.boolean().default(false),
  agendamentoDia: z.number({ error: 'Dia inválido' }).int().min(1, 'Use um dia de 1 a 28').max(28, 'Use um dia de 1 a 28'),
  agendamentoHora: z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/, 'Hora inválida (HH:MM)'),
});

/** Próxima execução agendada (ISO, horário de Brasília -03:00) ou null */
function proximaExecucao(c: { agendamentoAtivo: boolean; agendamentoDia: number; agendamentoHora: string; agendamentoUltimoMes: string | null }) {
  if (!c.agendamentoAtivo) return null;
  const a = agoraBrasilia();
  // Ainda não rodou neste mês = é a deste mês (se o horário já passou, roda no próximo minuto)
  const [ano, mes] = c.agendamentoUltimoMes !== mesChave(a.ano, a.mes) ? [a.ano, a.mes] : a.mes === 12 ? [a.ano + 1, 1] : [a.ano, a.mes + 1];
  return `${ano}-${dd(mes)}-${dd(c.agendamentoDia)}T${c.agendamentoHora}:00-03:00`;
}

export async function statusConfig(trx: Trx) {
  const c = await trx
    .selectFrom('automacaoBeijaflor')
    .select(['usuario', 'agendamentoAtivo', 'agendamentoDia', 'agendamentoHora', 'agendamentoUltimoMes', 'atualizadoEm'])
    .executeTakeFirst();
  const datas = datasDaRenovacao();
  if (!c) return { configurado: false as const, regra: datas };
  return {
    configurado: true as const,
    usuario: c.usuario,
    agendamentoAtivo: c.agendamentoAtivo,
    agendamentoDia: c.agendamentoDia,
    agendamentoHora: c.agendamentoHora,
    proximaExecucao: proximaExecucao(c),
    atualizadoEm: c.atualizadoEm,
    regra: datas,
  };
}

async function credenciais(trx: Trx) {
  const c = await trx.selectFrom('automacaoBeijaflor').select(['usuario', 'senhaCifrada']).executeTakeFirst();
  if (!c) throw new ErroApi(409, 'Cadastre antes o usuário e a senha do painel Beija-Flor', 'beijaflor_nao_configurado');
  return { usuario: c.usuario, senha: decifrar(c.senhaCifrada) };
}

async function registrarLog(trx: Trx, usuarioId: string, acao: 'alteracao' | 'exclusao', depois?: Record<string, unknown>) {
  const u = await trx.selectFrom('usuariosPlataforma').select(['nome', 'usuario']).where('id', '=', usuarioId).executeTakeFirst();
  await trx
    .insertInto('logs')
    .values({
      escopo: 'plataforma',
      tenantId: null,
      usuarioId,
      usuarioNome: u?.nome ?? '',
      usuarioLogin: u?.usuario ?? '',
      acao,
      entidade: 'automacao_beijaflor',
      registroId: '1',
      registroDescricao: 'Renovação Beija-Flor',
      depois: depois && JSON.stringify(depois),
    })
    .execute();
}

/** Testa o login no painel (com as credenciais salvas) */
export async function testarConexao(trx: Trx) {
  const { usuario, senha } = await credenciais(trx);
  await new PainelBeijaflor().entrar(usuario, senha);
  return { ok: true };
}

/** Salva credenciais e agendamento; usuário/senha novos são testados no painel antes de gravar */
export async function salvarConfig(trx: Trx, usuarioId: string, d: z.infer<typeof zConfig>) {
  const atual = await trx.selectFrom('automacaoBeijaflor').selectAll().executeTakeFirst();
  if (!d.senha && !atual) throw requisicaoInvalida('Informe a senha do painel', { senha: 'Campo obrigatório' });
  const senha = d.senha || decifrar(atual!.senhaCifrada);
  if (d.senha || d.usuario !== atual?.usuario) await new PainelBeijaflor().entrar(d.usuario, senha);

  // Ligou ou mudou o agendamento depois do horário deste mês: começa no mês que vem (não dispara na hora)
  const mudouAgenda = !atual?.agendamentoAtivo || atual.agendamentoDia !== d.agendamentoDia || atual.agendamentoHora !== d.agendamentoHora;
  const a = agoraBrasilia();
  const ultimoMes =
    d.agendamentoAtivo && mudouAgenda && jaPassouNoMes(d.agendamentoDia, d.agendamentoHora) ? mesChave(a.ano, a.mes) : (atual?.agendamentoUltimoMes ?? null);

  const valores = {
    usuario: d.usuario,
    senhaCifrada: cifrar(senha),
    agendamentoAtivo: d.agendamentoAtivo,
    agendamentoDia: d.agendamentoDia,
    agendamentoHora: d.agendamentoHora,
    agendamentoUltimoMes: ultimoMes,
    atualizadoEm: new Date(),
    atualizadoPor: usuarioId,
  };
  await trx
    .insertInto('automacaoBeijaflor')
    .values({ id: 1, ...valores })
    .onConflict((oc) => oc.column('id').doUpdateSet(valores))
    .execute();
  await registrarLog(trx, usuarioId, 'alteracao', {
    usuario: d.usuario,
    ...(d.senha && { senha: 'alterada' }),
    agendamento: d.agendamentoAtivo ? `todo dia ${d.agendamentoDia} às ${d.agendamentoHora}` : 'desligado',
  });
  return statusConfig(trx);
}

export async function excluirConfig(trx: Trx, usuarioId: string) {
  await trx.deleteFrom('automacaoBeijaflor').execute();
  await registrarLog(trx, usuarioId, 'exclusao');
}

/* ---------- Execução (uma por vez, estado em memória enquanto roda) ---------- */

type Situacao = 'executando' | 'concluida' | 'interrompida' | 'erro';

interface Execucao {
  id: string;
  origem: 'manual' | 'agendada';
  usuarioNome: string;
  situacao: Situacao;
  novaData: string;
  total: number;
  atualizados: number;
  pulados: number;
  erros: number;
  mensagem: string;
  iniciadaEm: Date;
  finalizadaEm: Date | null;
  logs: LogAutomacao[];
}

let execucao: Execucao | null = null;
/** Há uma execução iniciando ou em andamento */
let ocupado = false;
let pedidoParada = false;

const resumo = (e: Execucao) => {
  const { logs: _logs, ...r } = e;
  return r;
};

/** Execução atual (ou a última desde que a API subiu) com os logs a partir de `de` */
export function statusExecucao(de: number) {
  if (!execucao) return { execucao: null, logs: [], totalLogs: 0 };
  return { execucao: resumo(execucao), logs: execucao.logs.slice(Math.max(0, de)), totalLogs: execucao.logs.length };
}

export function pararExecucao() {
  if (execucao?.situacao !== 'executando') throw conflito('Nenhuma renovação em andamento');
  pedidoParada = true;
  return { ok: true };
}

/** Inicia em segundo plano e devolve na hora; acompanhe por statusExecucao */
export async function iniciarExecucao(origem: 'manual' | 'agendada', usuarioId?: string) {
  // Trava antes de qualquer await: dois cliques ao mesmo tempo não disparam duas
  if (ocupado) throw conflito('Já existe uma renovação em andamento');
  ocupado = true;
  let preparo;
  try {
    preparo = await comPlataforma(usuarioId, async (trx) => {
      const cred = await credenciais(trx);
      const usuarioNome = usuarioId
        ? ((await trx.selectFrom('usuariosPlataforma').select('nome').where('id', '=', usuarioId).executeTakeFirst())?.nome ?? '')
        : 'Agendamento';
      const { id } = await trx
        .insertInto('automacaoBeijaflorExecucoes')
        .values({ origem, usuarioId: usuarioId ?? null, usuarioNome })
        .returning('id')
        .executeTakeFirstOrThrow();
      return { cred, usuarioNome, id };
    });
  } catch (e) {
    ocupado = false;
    throw e;
  }
  const { cred, usuarioNome, id } = preparo;
  const { alvo, nova } = datasDaRenovacao();
  execucao = {
    id,
    origem,
    usuarioNome,
    situacao: 'executando',
    novaData: nova,
    total: 0,
    atualizados: 0,
    pulados: 0,
    erros: 0,
    mensagem: '',
    iniciadaEm: new Date(),
    finalizadaEm: null,
    logs: [],
  };
  pedidoParada = false;
  void executar(execucao, cred, alvo, nova);
  return resumo(execucao);
}

async function executar(e: Execucao, cred: { usuario: string; senha: string }, alvo: string, nova: string) {
  const log = (msg: string, tipo: LogAutomacao['tipo'] = 'info') => e.logs.push({ hora: horaAgora(), tipo, msg });
  try {
    log(`Validade a renovar: ${alvo} → ${nova}`);
    const painel = new PainelBeijaflor();
    log(`Entrando no painel com o usuário ${cred.usuario}…`);
    await painel.entrar(cred.usuario, cred.senha);
    log('Login realizado', 'sucesso');

    const clientes = await painel.listarClientes();
    e.total = clientes.length;
    const candidatos = clientes.filter((c) => c.situacao.toLowerCase() === 'ativa' && c.validade === alvo);
    const ativos = clientes.filter((c) => c.situacao.toLowerCase() === 'ativa').length;
    e.pulados = clientes.length - candidatos.length;
    log(`${clientes.length} cliente(s) no painel, ${ativos} ativo(s); ${candidatos.length} com validade ${alvo} serão renovados`);

    for (const [i, c] of candidatos.entries()) {
      if (pedidoParada) {
        e.situacao = 'interrompida';
        e.pulados += candidatos.length - i;
        log(`Interrompida pelo usuário após ${i} de ${candidatos.length} cliente(s)`, 'aviso');
        break;
      }
      await renovar(painel, c, alvo, nova, e, log, `${i + 1}/${candidatos.length}`);
      await new Promise((r) => setTimeout(r, PAUSA_ENTRE_CLIENTES));
    }
    if (e.situacao === 'executando') e.situacao = 'concluida';
    log(`Fim: ${e.atualizados} renovado(s), ${e.pulados} pulado(s), ${e.erros} erro(s)`, e.erros ? 'aviso' : 'sucesso');
  } catch (err) {
    e.situacao = 'erro';
    e.mensagem = err instanceof Error ? err.message : String(err);
    log(`Erro: ${e.mensagem}`, 'erro');
  } finally {
    e.finalizadaEm = new Date();
    await comPlataforma(undefined, (trx) =>
      trx
        .updateTable('automacaoBeijaflorExecucoes')
        .set({
          situacao: e.situacao,
          novaData: e.novaData,
          total: e.total,
          atualizados: e.atualizados,
          pulados: e.pulados,
          erros: e.erros,
          mensagem: e.mensagem,
          logs: JSON.stringify(e.logs),
          finalizadaEm: e.finalizadaEm,
        })
        .where('id', '=', e.id)
        .execute(),
    ).catch((err) => console.error('Renovação Beija-Flor: falha ao gravar o histórico', err));
    ocupado = false;
  }
}

async function renovar(painel: PainelBeijaflor, c: ClienteRevenda, alvo: string, nova: string, e: Execucao, log: (m: string, t?: LogAutomacao['tipo']) => void, pos: string) {
  try {
    const r = await painel.alterarValidade(c.id, alvo, nova);
    if (r.gravou) {
      e.atualizados++;
      log(`${pos} ${c.nome}: ${alvo} → ${nova}`, 'sucesso');
    } else {
      e.pulados++;
      log(`${pos} ${c.nome}: pulado, a validade no cadastro é ${r.encontrada || 'vazia'}`, 'aviso');
    }
  } catch (err) {
    // Sessão caiu / painel fora: não adianta seguir com os demais
    if (err instanceof ErroApi) throw err;
    e.erros++;
    log(`${pos} ${c.nome}: erro, ${err instanceof Error ? err.message : err}`, 'erro');
  }
}

/* ---------- Histórico ---------- */

export function listarExecucoes(trx: Trx) {
  return trx
    .selectFrom('automacaoBeijaflorExecucoes')
    .select(['id', 'origem', 'usuarioNome', 'situacao', 'novaData', 'total', 'atualizados', 'pulados', 'erros', 'mensagem', 'iniciadaEm', 'finalizadaEm'])
    .orderBy('iniciadaEm', 'desc')
    .limit(30)
    .execute();
}

export function obterExecucao(trx: Trx, id: string) {
  return trx.selectFrom('automacaoBeijaflorExecucoes').selectAll().where('id', '=', id).executeTakeFirst();
}

/* ---------- Agendamento ---------- */

/** Confere o agendamento a cada minuto; reserva o mês no banco antes de rodar (não repete no mesmo mês) */
async function verificarAgendamento() {
  const a = agoraBrasilia();
  const mes = mesChave(a.ano, a.mes);
  const reservado = await comPlataforma(undefined, async (trx) => {
    const c = await trx.selectFrom('automacaoBeijaflor').select(['agendamentoAtivo', 'agendamentoDia', 'agendamentoHora', 'agendamentoUltimoMes']).executeTakeFirst();
    if (!c?.agendamentoAtivo || c.agendamentoUltimoMes === mes || !jaPassouNoMes(c.agendamentoDia, c.agendamentoHora)) return false;
    if (ocupado) return false; // tenta de novo no próximo minuto
    const r = await trx
      .updateTable('automacaoBeijaflor')
      .set({ agendamentoUltimoMes: mes })
      .where('id', '=', 1)
      .where((eb) => eb.or([eb('agendamentoUltimoMes', 'is', null), eb('agendamentoUltimoMes', '!=', mes)]))
      .executeTakeFirst();
    return Number(r.numUpdatedRows) > 0;
  });
  if (reservado) {
    console.log(`Renovação Beija-Flor: execução agendada de ${mes}`);
    await iniciarExecucao('agendada');
  }
}

/** Liga o agendador (chamado na subida da API). Execuções que ficaram "executando" numa queda viram erro. */
export async function iniciarAgendador() {
  await comPlataforma(undefined, (trx) =>
    trx
      .updateTable('automacaoBeijaflorExecucoes')
      .set({ situacao: 'erro', mensagem: 'A API foi reiniciada durante a execução', finalizadaEm: new Date() })
      .where('situacao', '=', 'executando')
      .execute(),
  );
  const tick = () => verificarAgendamento().catch((e) => console.error('Renovação Beija-Flor (agendamento):', e instanceof Error ? e.message : e));
  setInterval(tick, 60_000).unref();
  void tick();
}
