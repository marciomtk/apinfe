import { z } from 'zod';
import { comPlataforma, comTenant, type Trx } from '../../../db/contexto.js';
import { naoEncontrado, requisicaoInvalida, semPermissao } from '../../../core/erros.js';
import { enviarEmail } from '../../../core/email/enviar.js';
import { modeloRelatoriosAgendados } from '../../../core/email/modelos.js';
import { CHAVES_PERIODO, hojeBrasilia, intervaloDoPeriodo, proximoEnvio, resumoRecorrencia, rotuloPeriodo, zRecorrencia, type Periodo, type Recorrencia } from './calendario.js';
import { gerarRelatorioPdf, relatorioAgendavel, RELATORIOS_AGENDAVEIS } from './pdf.js';

/*
 * Agendador de relatórios: cada agendamento manda por e-mail (mesmo envio SMTP da recuperação de senha) os
 * relatórios em PDF, com o período relativo à data do envio, na recorrência e no horário escolhidos.
 * Qualquer usuário agenda e vê/edita os seus; o administrador vê todos. Relatório restrito (Comissões) exige
 * que quem agendou seja administrador, ao salvar e em cada envio.
 */

export interface UsuarioAgendador {
  id: string;
  perfil: 'administrador' | 'usuario';
}

const zEmail = z.string().trim().toLowerCase().email('E-mail inválido');

export const zAgendamento = z.object({
  nome: z.string().trim().min(1, 'Campo obrigatório').max(150, 'Máximo de 150 caracteres'),
  relatorios: z
    .array(
      z.object({
        relatorio: z.string().refine((v) => !!relatorioAgendavel(v), 'Escolha um relatório da lista'),
        tipoPeriodo: z.string().min(1, 'Campo obrigatório'),
        periodo: z.enum(CHAVES_PERIODO, { message: 'Campo obrigatório' }),
      }),
    )
    .min(1, 'Selecione ao menos um relatório')
    .max(10, 'Selecione até 10 relatórios'),
  recorrencia: zRecorrencia,
  horario: z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/, 'Horário inválido'),
  emails: z.array(zEmail).min(1, 'Informe ao menos um e-mail').max(20, 'Até 20 e-mails'),
  mensagem: z.string().trim().min(1, 'Campo obrigatório').max(2000, 'Máximo de 2000 caracteres'),
  ativo: z.boolean().default(true),
});
export type AgendamentoEntrada = z.infer<typeof zAgendamento>;

/** Relatórios que este usuário pode agendar */
export const relatoriosDoUsuario = (u: UsuarioAgendador) => RELATORIOS_AGENDAVEIS.filter((r) => !r.soAdministrador || u.perfil === 'administrador');

function conferir(d: AgendamentoEntrada, perfil: UsuarioAgendador['perfil']) {
  d.relatorios.forEach((r, i) => {
    const rel = relatorioAgendavel(r.relatorio)!;
    if (rel.soAdministrador && perfil !== 'administrador') throw semPermissao(`O relatório "${rel.nome}" é restrito ao administrador`);
    if (!rel.tiposPeriodo.some((t) => t.chave === r.tipoPeriodo))
      throw requisicaoInvalida('Tipo de período inválido para o relatório', { [`relatorios.${i}.tipoPeriodo`]: 'Escolha da lista' });
  });
}

type Linha = Awaited<ReturnType<typeof consulta>>[number];
const consulta = (trx: Trx) =>
  trx
    .selectFrom('agendamentosRelatorio as a')
    .leftJoin('usuarios as u', 'u.id', 'a.criadoPor')
    .select([
      'a.id',
      'a.nome',
      'a.relatorios',
      'a.recorrencia',
      'a.horario',
      'a.emails',
      'a.mensagem',
      'a.ativo',
      'a.inicio',
      'a.proximoEnvio',
      'a.ultimoEnvio',
      'a.criadoPor',
      'a.criadoEm',
      'u.nome as criadoPorNome',
    ])
    .execute();

const paraTela = (a: Linha) => ({
  id: a.id,
  nome: a.nome,
  relatorios: a.relatorios,
  recorrencia: a.recorrencia,
  resumo: resumoRecorrencia(a.recorrencia as Recorrencia),
  horario: a.horario,
  emails: a.emails,
  mensagem: a.mensagem,
  ativo: a.ativo,
  proximoEnvio: a.ativo ? a.proximoEnvio : null,
  ultimoEnvio: a.ultimoEnvio,
  criadoPor: a.criadoPorNome ?? '',
  criadoPorId: a.criadoPor,
  criadoEm: a.criadoEm,
});

/** Agendamentos visíveis: os do usuário (o administrador vê todos) */
export async function listarAgendamentos(trx: Trx, u: UsuarioAgendador) {
  const todos = await consulta(trx);
  return todos
    .filter((a) => u.perfil === 'administrador' || a.criadoPor === u.id)
    .sort((a, b) => a.nome.localeCompare(b.nome, 'pt-BR'))
    .map(paraTela);
}

async function obterVisivel(trx: Trx, id: string, u: UsuarioAgendador) {
  const a = (await consulta(trx)).find((x) => x.id === id);
  if (!a || (u.perfil !== 'administrador' && a.criadoPor !== u.id)) throw naoEncontrado('Agendamento não encontrado');
  return a;
}

export async function salvarAgendamento(trx: Trx, id: string | null, d: AgendamentoEntrada, u: UsuarioAgendador) {
  conferir(d, u.perfil);
  const atual = id ? await obterVisivel(trx, id, u) : null;
  const inicio = atual?.inicio ?? hojeBrasilia();
  const proximo = d.ativo ? proximoEnvio(d.recorrencia, d.horario, inicio) : null;
  const valores = {
    nome: d.nome,
    relatorios: JSON.stringify(d.relatorios),
    recorrencia: JSON.stringify(d.recorrencia),
    horario: d.horario,
    emails: JSON.stringify([...new Set(d.emails)]),
    mensagem: d.mensagem,
    ativo: d.ativo,
    proximoEnvio: proximo,
  };
  const salvoId = atual
    ? (await trx.updateTable('agendamentosRelatorio').set(valores).where('id', '=', atual.id).returning('id').executeTakeFirstOrThrow()).id
    : (await trx.insertInto('agendamentosRelatorio').values({ ...valores, inicio }).returning('id').executeTakeFirstOrThrow()).id;
  return paraTela(await obterVisivel(trx, salvoId, u));
}

export async function alternarAtivo(trx: Trx, id: string, ativo: boolean, u: UsuarioAgendador) {
  const a = await obterVisivel(trx, id, u);
  const proximo = ativo ? proximoEnvio(a.recorrencia as Recorrencia, a.horario, a.inicio) : null;
  await trx.updateTable('agendamentosRelatorio').set({ ativo, proximoEnvio: proximo }).where('id', '=', id).execute();
  return paraTela(await obterVisivel(trx, id, u));
}

export async function excluirAgendamento(trx: Trx, id: string, u: UsuarioAgendador) {
  await obterVisivel(trx, id, u);
  await trx.deleteFrom('agendamentosRelatorio').where('id', '=', id).execute();
}

export async function enviosDoAgendamento(trx: Trx, id: string, u: UsuarioAgendador) {
  await obterVisivel(trx, id, u);
  return trx
    .selectFrom('agendamentosRelatorioEnvios')
    .select(['id', 'criadoEm as data', 'manual', 'situacao', 'mensagem'])
    .where('agendamentoId', '=', id)
    .orderBy('criadoEm', 'desc')
    .limit(50)
    .execute();
}

/* ---------------- Envio ---------------- */

const nomeArquivo = (nome: string, de: string, ate: string) =>
  `${nome
    .normalize('NFD')
    .replace(/[̀-ͯ]/g, '')
    .replace(/[^\w]+/g, '-')
    .replace(/^-|-$/g, '')
    .toLowerCase()}_${de}_a_${ate}.pdf`;

/**
 * Gera os PDFs e envia o e-mail; grava o resultado no histórico. Não lança erro: devolve o envio gravado.
 * Quem agendou precisa continuar ativo e com acesso aos relatórios.
 */
export async function executarEnvio(trx: Trx, id: string, manual: boolean) {
  const a = (await consulta(trx)).find((x) => x.id === id);
  if (!a) throw naoEncontrado('Agendamento não encontrado');
  let situacao: 'enviado' | 'erro' = 'enviado';
  let mensagem = '';
  try {
    const autor = a.criadoPor ? await trx.selectFrom('usuarios').select(['nome', 'perfil']).where('id', '=', a.criadoPor).executeTakeFirst() : undefined;
    if (!autor) throw new Error('O usuário que criou o agendamento não existe mais');
    const empresa = await trx.selectFrom('tenants').select(['razaoSocial', 'nome', 'documento']).executeTakeFirst();
    // Logotipo da empresa no cabeçalho do PDF (mesmo da impressão da tela)
    const marca = await trx.selectFrom('empresasMarca').select(['imagem', 'tipo']).executeTakeFirst();
    const logo = marca?.imagem ? `data:${marca.tipo};base64,${marca.imagem.toString('base64')}` : null;
    const hoje = hojeBrasilia();
    const anexos: { nome: string; conteudo: Buffer }[] = [];
    const nomes: string[] = [];
    for (const r of a.relatorios) {
      const rel = relatorioAgendavel(r.relatorio);
      if (!rel) throw new Error(`Relatório desconhecido: ${r.relatorio}`);
      if (rel.soAdministrador && autor.perfil !== 'administrador') throw new Error(`Quem agendou não tem mais acesso ao relatório "${rel.nome}"`);
      const { de, ate } = intervaloDoPeriodo(r.periodo as Periodo, hoje);
      const pdf = await gerarRelatorioPdf(trx, rel.chave, { empresa: empresa?.razaoSocial || empresa?.nome || '', documento: empresa?.documento ?? '', logo, usuario: autor.nome, de, ate });
      anexos.push({ nome: nomeArquivo(rel.nome, de, ate), conteudo: pdf });
      nomes.push(`${rel.nome} — ${rotuloPeriodo(r.periodo)} (${de.split('-').reverse().join('/')} a ${ate.split('-').reverse().join('/')})`);
    }
    const html = modeloRelatoriosAgendados({ titulo: a.nome, mensagem: a.mensagem, relatorios: nomes, empresa: empresa?.razaoSocial || empresa?.nome || '' });
    await enviarEmail({ para: a.emails.join(', '), assunto: a.nome, html, anexos });
    mensagem = `Enviado para ${a.emails.join(', ')}`;
  } catch (e) {
    situacao = 'erro';
    mensagem = e instanceof Error ? e.message : String(e);
  }
  const envio = await trx
    .insertInto('agendamentosRelatorioEnvios')
    .values({ agendamentoId: id, manual, situacao, mensagem: mensagem.slice(0, 1000) })
    .returning(['id', 'criadoEm as data', 'manual', 'situacao', 'mensagem'])
    .executeTakeFirstOrThrow();
  if (situacao === 'enviado') await trx.updateTable('agendamentosRelatorio').set({ ultimoEnvio: new Date() }).where('id', '=', id).execute();
  return envio;
}

/** "Enviar agora" (não muda o próximo envio) */
export async function enviarAgora(trx: Trx, id: string, u: UsuarioAgendador) {
  await obterVisivel(trx, id, u);
  return executarEnvio(trx, id, true);
}

/* ---------------- Rotina (a cada minuto) ---------------- */

let rodando = false;

/**
 * Envia os agendamentos vencidos de todas as empresas. Antes de enviar, reserva o agendamento movendo o
 * próximo envio (update condicionado ao valor lido): duas instâncias da API não mandam o mesmo envio.
 */
export async function enviarVencidos(agora = new Date()) {
  if (rodando) return 0;
  rodando = true;
  let enviados = 0;
  try {
    const vencidos = await comPlataforma(undefined, (trx) =>
      trx
        .selectFrom('agendamentosRelatorio')
        .select(['id', 'tenantId', 'criadoPor', 'recorrencia', 'horario', 'inicio', 'proximoEnvio'])
        .where('ativo', '=', true)
        .where('proximoEnvio', '<=', agora)
        .orderBy('proximoEnvio')
        .limit(50)
        .execute(),
    );
    for (const v of vencidos) {
      const seguinte = proximoEnvio(v.recorrencia as Recorrencia, v.horario, v.inicio, agora);
      const reservado = await comPlataforma(undefined, async (trx) => {
        const r = await trx
          .updateTable('agendamentosRelatorio')
          .set({ proximoEnvio: seguinte })
          .where('id', '=', v.id)
          .where('proximoEnvio', '=', v.proximoEnvio!)
          .executeTakeFirst();
        return Number(r.numUpdatedRows) > 0;
      });
      if (!reservado) continue;
      await comTenant(v.tenantId, v.criadoPor ?? undefined, (trx) => executarEnvio(trx, v.id, false));
      enviados++;
    }
  } finally {
    rodando = false;
  }
  return enviados;
}

/** Liga a rotina do agendador (chamado na subida da API) */
export function iniciarAgendadorRelatorios() {
  const tick = () => void enviarVencidos().catch((e) => console.error('Agendador de relatórios:', e instanceof Error ? e.message : e));
  setInterval(tick, 60_000).unref();
  tick();
}

