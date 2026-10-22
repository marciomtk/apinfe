import { z } from 'zod';

/*
 * Datas do agendador de relatórios, sempre no horário de Brasília (UTC−3, sem horário de verão desde 2019):
 *  - períodos relativos à data do envio ("Mês atual", "Última semana"…);
 *  - recorrência (dia/semana/mês/ano) e o cálculo do próximo envio.
 * Datas no formato aaaa-mm-dd; semana de domingo a sábado.
 */

const FUSO = '-03:00';

/* ---------------- Datas (aaaa-mm-dd) ---------------- */

const partes = (iso: string) => iso.split('-').map(Number) as [number, number, number];
const paraIso = (a: number, m: number, d: number) => {
  const dt = new Date(Date.UTC(a, m - 1, d));
  return dt.toISOString().slice(0, 10);
};
export const somarDias = (iso: string, n: number) => {
  const [a, m, d] = partes(iso);
  return paraIso(a, m, d + n);
};
const ultimoDiaDoMes = (a: number, m: number) => new Date(Date.UTC(a, m, 0)).getUTCDate();
/** 0 = domingo … 6 = sábado */
export const diaDaSemana = (iso: string) => new Date(`${iso}T12:00:00Z`).getUTCDay();
const diasEntre = (de: string, ate: string) => Math.round((Date.parse(`${ate}T00:00:00Z`) - Date.parse(`${de}T00:00:00Z`)) / 86_400_000);
const inicioDaSemana = (iso: string) => somarDias(iso, -diaDaSemana(iso));

/** Hoje (aaaa-mm-dd) em Brasília */
export const hojeBrasilia = (agora = new Date()) => new Date(agora.getTime() - 3 * 3_600_000).toISOString().slice(0, 10);

/* ---------------- Períodos relativos ---------------- */

export const PERIODOS = [
  ['ultimo-dia', 'Último dia'],
  ['dia-atual', 'Dia atual'],
  ['proximo-dia', 'Próximo dia'],
  ['ultima-semana', 'Última semana'],
  ['semana-atual', 'Semana atual'],
  ['proxima-semana', 'Próxima semana'],
  ['ultimos-15-dias', 'Últimos 15 dias'],
  ['proximos-15-dias', 'Próximos 15 dias'],
  ['ultimo-mes', 'Último mês'],
  ['mes-atual', 'Mês atual'],
  ['proximo-mes', 'Próximo mês'],
  ['ultimo-ano', 'Último ano'],
  ['ano-atual', 'Ano atual'],
  ['proximo-ano', 'Próximo ano'],
  ['ultimos-30-dias', 'Últimos 30 dias'],
  ['proximos-30-dias', 'Próximos 30 dias'],
  ['ultimos-12-meses', 'Últimos 12 meses'],
  ['proximos-12-meses', 'Próximos 12 meses'],
] as const;
export type Periodo = (typeof PERIODOS)[number][0];
export const CHAVES_PERIODO = PERIODOS.map((p) => p[0]) as [Periodo, ...Periodo[]];
export const rotuloPeriodo = (p: string) => PERIODOS.find((x) => x[0] === p)?.[1] ?? p;

const mes = (iso: string, deslocamento: number) => {
  const [a, m] = partes(iso);
  const alvo = new Date(Date.UTC(a, m - 1 + deslocamento, 1));
  const aa = alvo.getUTCFullYear();
  const mm = alvo.getUTCMonth() + 1;
  return { de: paraIso(aa, mm, 1), ate: paraIso(aa, mm, ultimoDiaDoMes(aa, mm)) };
};

/** Intervalo { de, ate } do período relativo à data do envio (hoje) */
export function intervaloDoPeriodo(p: Periodo, hoje: string): { de: string; ate: string } {
  const [a] = partes(hoje);
  const semana = (n: number) => {
    const ini = somarDias(inicioDaSemana(hoje), 7 * n);
    return { de: ini, ate: somarDias(ini, 6) };
  };
  switch (p) {
    case 'ultimo-dia':
      return { de: somarDias(hoje, -1), ate: somarDias(hoje, -1) };
    case 'dia-atual':
      return { de: hoje, ate: hoje };
    case 'proximo-dia':
      return { de: somarDias(hoje, 1), ate: somarDias(hoje, 1) };
    case 'ultima-semana':
      return semana(-1);
    case 'semana-atual':
      return semana(0);
    case 'proxima-semana':
      return semana(1);
    case 'ultimos-15-dias':
      return { de: somarDias(hoje, -15), ate: somarDias(hoje, -1) };
    case 'proximos-15-dias':
      return { de: somarDias(hoje, 1), ate: somarDias(hoje, 15) };
    case 'ultimo-mes':
      return mes(hoje, -1);
    case 'mes-atual':
      return mes(hoje, 0);
    case 'proximo-mes':
      return mes(hoje, 1);
    case 'ultimo-ano':
      return { de: `${a - 1}-01-01`, ate: `${a - 1}-12-31` };
    case 'ano-atual':
      return { de: `${a}-01-01`, ate: `${a}-12-31` };
    case 'proximo-ano':
      return { de: `${a + 1}-01-01`, ate: `${a + 1}-12-31` };
    case 'ultimos-30-dias':
      return { de: somarDias(hoje, -30), ate: somarDias(hoje, -1) };
    case 'proximos-30-dias':
      return { de: somarDias(hoje, 1), ate: somarDias(hoje, 30) };
    case 'ultimos-12-meses':
      return { de: mes(hoje, -12).de, ate: mes(hoje, -1).ate };
    case 'proximos-12-meses':
      return { de: mes(hoje, 1).de, ate: mes(hoje, 12).ate };
  }
}

/* ---------------- Recorrência ---------------- */

const zDiaSemana = z.number().int().min(0).max(6);
/** 1 = primeira … 4 = quarta, 5 = última */
const zOrdem = z.number().int().min(1).max(5);
const zDiaMes = z.number().int().min(1).max(31);
const zCada = z.coerce.number().int().min(1, 'Mínimo 1').max(99, 'Até 99');

export const zRecorrencia = z.discriminatedUnion('unidade', [
  z.object({ unidade: z.literal('dia'), cada: zCada }),
  z.object({ unidade: z.literal('semana'), cada: zCada, dias: z.array(zDiaSemana).min(1, 'Escolha ao menos um dia da semana').max(7) }),
  z.object({
    unidade: z.literal('mes'),
    cada: zCada,
    modo: z.enum(['dia', 'ordinal']),
    dia: zDiaMes.default(1),
    ordem: zOrdem.default(1),
    diaSemana: zDiaSemana.default(1),
  }),
  z.object({
    unidade: z.literal('ano'),
    cada: z.literal(1).default(1),
    modo: z.enum(['dia', 'ordinal']),
    dia: zDiaMes.default(1),
    ordem: zOrdem.default(1),
    diaSemana: zDiaSemana.default(1),
    mes: z.number().int().min(1).max(12).default(1),
  }),
]);
export type Recorrencia = z.infer<typeof zRecorrencia>;

/** O dia bate com "no dia N" (sem o dia no mês: o último) ou "na N-ésima/última <dia da semana>" */
function bateNoMes(iso: string, r: { modo: 'dia' | 'ordinal'; dia: number; ordem: number; diaSemana: number }) {
  const [a, m, d] = partes(iso);
  if (r.modo === 'dia') return d === Math.min(r.dia, ultimoDiaDoMes(a, m));
  if (diaDaSemana(iso) !== r.diaSemana) return false;
  if (r.ordem === 5) return d + 7 > ultimoDiaDoMes(a, m);
  return Math.ceil(d / 7) === r.ordem;
}

/** O envio acontece neste dia? (conta "a cada N" a partir do início) */
export function enviaNoDia(r: Recorrencia, inicio: string, iso: string) {
  if (iso < inicio) return false;
  const [ai, mi] = partes(inicio);
  const [a, m] = partes(iso);
  switch (r.unidade) {
    case 'dia':
      return diasEntre(inicio, iso) % r.cada === 0;
    case 'semana':
      return r.dias.includes(diaDaSemana(iso)) && (diasEntre(inicioDaSemana(inicio), inicioDaSemana(iso)) / 7) % r.cada === 0;
    case 'mes':
      return ((a - ai) * 12 + (m - mi)) % r.cada === 0 && bateNoMes(iso, r);
    case 'ano':
      return m === r.mes && bateNoMes(iso, r);
  }
}

/** Próximo envio depois de `depoisDe` (data e hora), no horário hh:mm de Brasília; null se não houver em 5 anos */
export function proximoEnvio(r: Recorrencia, horario: string, inicio: string, depoisDe = new Date()): Date | null {
  let dia = hojeBrasilia(depoisDe);
  for (let i = 0; i < 366 * 5; i++, dia = somarDias(dia, 1)) {
    if (!enviaNoDia(r, inicio, dia)) continue;
    const quando = new Date(`${dia}T${horario}:00${FUSO}`);
    if (quando > depoisDe) return quando;
  }
  return null;
}

const NOMES_DIA = ['domingo', 'segunda-feira', 'terça-feira', 'quarta-feira', 'quinta-feira', 'sexta-feira', 'sábado'];
const NOMES_MES = ['janeiro', 'fevereiro', 'março', 'abril', 'maio', 'junho', 'julho', 'agosto', 'setembro', 'outubro', 'novembro', 'dezembro'];
const ORDEM = ['', 'primeira', 'segunda', 'terceira', 'quarta', 'última'];

/** Resumo em texto ("Enviar sempre no dia 1", "Enviar a cada 2 semanas") */
export function resumoRecorrencia(r: Recorrencia) {
  const quando = (x: { modo: 'dia' | 'ordinal'; dia: number; ordem: number; diaSemana: number }) =>
    x.modo === 'dia' ? `no dia ${x.dia}` : `na ${ORDEM[x.ordem]} ${NOMES_DIA[x.diaSemana]}`;
  switch (r.unidade) {
    case 'dia':
      return r.cada === 1 ? 'Enviar todos os dias' : `Enviar a cada ${r.cada} dias`;
    case 'semana':
      return `Enviar ${r.cada === 1 ? 'toda semana' : `a cada ${r.cada} semanas`}: ${[...r.dias].sort().map((d) => NOMES_DIA[d]).join(', ')}`;
    case 'mes':
      return `Enviar ${r.cada === 1 ? 'todo mês' : `a cada ${r.cada} meses`} ${quando(r)}`;
    case 'ano':
      return `Enviar todo ano ${quando(r)} de ${NOMES_MES[r.mes - 1]}`;
  }
}
