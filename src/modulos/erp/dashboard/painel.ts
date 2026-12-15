import { sql } from 'kysely';
import { z } from 'zod';
import type { Trx } from '../../../db/contexto.js';
import { zData } from '../../../core/http.js';
import { saldosAntes } from '../financeiro/lancamentos.js';
import { hojeBrasilia, somarDias } from '../relatorios/calendario.js';
import { mesesEntre } from '../relatorios/dre.js';
import { comparar, diasEntre, NAO_INFORMADO, nomesPessoas, num, r2, r3 } from '../relatorios/base.js';
import { carregarBaixas, carregarFatos, carregarNomes, carregarParcelas, rotuloParcela, saldoParcela } from '../relatorios/financeiro.js';
import { carregarVendas, clientePadrao, totaisOs, type DadosOs } from '../relatorios/vendas.js';

/*
 * Dashboard (Início): os números do período escolhido e as janelas fixas ao redor dele, numa chamada só.
 * As regras são as dos relatórios, para os valores baterem:
 *  - venda = venda do PDV (data da venda em Brasília; NFC-e cancelada não entra) ou OS concluída com conta a receber
 *    (data de conclusão); faturamento = valor líquido (relatorios/vendas.ts);
 *  - recebido/pago = baixas pela data do pagamento: valor + juros + multa − desconto (relatorios/financeiro.ts);
 *  - saldo em contas = saldo realizado (saldo inicial + baixas ± transferências), sem os cartões de crédito;
 *  - a receber/a pagar = parcelas em aberto (valor − baixado − perda), vencidas antes de hoje ou a vencer.
 */

export const zFiltroPainel = z
  .object({ de: zData, ate: zData })
  .refine((f) => f.de <= f.ate, { message: 'A data inicial é maior que a final', path: ['de'] })
  .refine((f) => diasEntre(f.de, f.ate) <= 366, { message: 'Escolha um período de até um ano', path: ['de'] });
export type FiltroPainel = z.infer<typeof zFiltroPainel>;

/* ============================== Datas ============================== */

const ultimoDia = (iso: string) => {
  const [a, m] = iso.split('-').map(Number);
  return `${iso.slice(0, 7)}-${String(new Date(Date.UTC(a, m, 0)).getUTCDate()).padStart(2, '0')}`;
};
/** 'AAAA-MM' somado de n meses */
const somarMeses = (mes: string, n: number) => {
  const [a, m] = mes.split('-').map(Number);
  const d = new Date(Date.UTC(a, m - 1 + n, 1));
  return `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, '0')}`;
};
const diasDe = (de: string, ate: string) => Array.from({ length: diasEntre(de, ate) + 1 }, (_, i) => somarDias(de, i));
const menor = (a: string, b: string) => (a < b ? a : b);

/** Período anterior de mesma duração: meses cheios → os meses cheios de antes; senão, os dias logo antes */
export function periodoAnterior(de: string, ate: string) {
  if (de.endsWith('-01') && ate === ultimoDia(ate)) {
    const meses = mesesEntre(de, ate).length;
    return { de: `${somarMeses(de.slice(0, 7), -meses)}-01`, ate: somarDias(de, -1) };
  }
  const n = diasEntre(de, ate) + 1;
  return { de: somarDias(de, -n), ate: somarDias(de, -1) };
}

/* ============================== Somas por dia ============================== */

type PorDia = Map<string, { pdv: number; os: number; vendas: number }>;

/** Faturamento (líquido) de cada dia, separado em PDV e OS, e a quantidade de vendas */
async function faturamentoPorDia(trx: Trx, de: string, ate: string): Promise<PorDia> {
  const [pdv, ordens] = await Promise.all([
    trx
      .selectFrom('vendasPdv')
      // Mesma data da venda dos relatórios: o horário de Brasília (UTC−3)
      .select(sql<string>`to_char((criado_em at time zone 'UTC') - interval '3 hours', 'YYYY-MM-DD')`.as('dia'))
      .select((eb) => eb.fn.sum<string>('total').as('total'))
      .select((eb) => eb.fn.countAll<string>().as('n'))
      .where('criadoEm', '>=', new Date(`${de}T00:00:00-03:00`))
      .where('criadoEm', '<', new Date(`${somarDias(ate, 1)}T00:00:00-03:00`))
      .where('nfce', '<>', 'cancelada')
      .groupBy(sql`1`)
      .execute(),
    trx
      .selectFrom('ordensServico')
      .select(['dataConclusao', 'dados'])
      .where('situacao', '=', 'concluida')
      .where('dataConclusao', '>=', de)
      .where('dataConclusao', '<=', ate)
      .where('receitaId', 'is not', null)
      .execute(),
  ]);
  const out: PorDia = new Map();
  const dia = (d: string) => out.get(d) ?? out.set(d, { pdv: 0, os: 0, vendas: 0 }).get(d)!;
  for (const p of pdv) {
    const x = dia(p.dia);
    x.pdv = r2(x.pdv + num(p.total));
    x.vendas += num(p.n);
  }
  for (const o of ordens) {
    const x = dia(String(o.dataConclusao));
    x.os = r2(x.os + totaisOs(o.dados as DadosOs).liquido);
    x.vendas += 1;
  }
  return out;
}

/** Recebimentos e pagamentos (baixas) de cada dia */
async function baixasPorDia(trx: Trx, de: string, ate: string) {
  const linhas = await trx
    .selectFrom('parcelaBaixas as b')
    .innerJoin('lancamentoParcelas as p', 'p.id', 'b.parcelaId')
    .innerJoin('lancamentos as l', 'l.id', 'p.lancamentoId')
    .select(['b.data', 'l.tipo'])
    .select((eb) => eb.fn.sum<string>(sql`b.valor + b.juros + b.multa - b.desconto`).as('total'))
    .where('b.data', '>=', de)
    .where('b.data', '<=', ate)
    .groupBy(['b.data', 'l.tipo'])
    .execute();
  const out = new Map<string, { recebido: number; pago: number }>();
  for (const l of linhas) {
    const d = String(l.data);
    const x = out.get(d) ?? out.set(d, { recebido: 0, pago: 0 }).get(d)!;
    if (l.tipo === 'receita') x.recebido = r2(x.recebido + num(l.total));
    else x.pago = r2(x.pago + num(l.total));
  }
  return out;
}

const somaDias = <T>(mapa: Map<string, T>, de: string, ate: string, valor: (x: T) => number) => {
  let s = 0;
  for (const [d, x] of mapa) if (d >= de && d <= ate) s += valor(x);
  return r2(s);
};

/**
 * Série acumulada do período, dia a dia, com o acumulado do período anterior no mesmo dia (para comparar).
 * Dias depois de hoje ficam sem valor (a linha do período para em hoje); o anterior segue até o fim.
 */
function serieAcumulada(dias: string[], anteriores: string[], valorDoDia: (d: string) => number, hoje: string) {
  let atual = 0;
  let anterior = 0;
  return dias.map((data, i) => {
    atual += valorDoDia(data);
    if (i < anteriores.length) anterior += valorDoDia(anteriores[i]);
    // Período anterior mais longo (ex.: 31 dias antes de um de 30): o que sobra entra no último dia
    if (i === dias.length - 1) for (const d of anteriores.slice(dias.length)) anterior += valorDoDia(d);
    return { data, valor: data > hoje ? null : r2(atual), anterior: r2(anterior) };
  });
}

/** Os maiores `n` e o resto somado em "Outras" */
function principais(itens: { nome: string; valor: number }[], n: number, outros: string) {
  const ordenados = itens.filter((i) => i.valor > 0.004).sort((a, b) => b.valor - a.valor || comparar(a.nome, b.nome));
  const resto = r2(ordenados.slice(n).reduce((s, i) => s + i.valor, 0));
  return [...ordenados.slice(0, n).map((i) => ({ nome: i.nome, valor: r2(i.valor) })), ...(resto > 0.004 ? [{ nome: outros, valor: resto }] : [])];
}

/* ============================== Saldo em contas ============================== */

/** Contas ativas (sem cartão de crédito) com o saldo de hoje, e o saldo total no fim de cada dia do período */
async function saldoEmContas(trx: Trx, dias: string[], hoje: string) {
  const contas = (await trx.selectFrom('contasFinanceiras').select(['id', 'nome', 'tipo', 'ativo', 'saldoInicial', 'inicioLancamentos']).execute()).filter(
    (c) => c.tipo !== 'cartao',
  );
  const ids = new Set(contas.map((c) => c.id));
  const [agora, antes] = await Promise.all([saldosAntes(trx, somarDias(hoje, 1)), saldosAntes(trx, dias[0])]);
  const saldoDe = new Map(agora.map((s) => [s.contaId, s.saldo]));
  // Pelo tamanho do saldo (positivo ou negativo): a conta no vermelho não fica escondida em "e mais n contas"
  const lista = contas
    .filter((c) => c.ativo || Math.abs(saldoDe.get(c.id) ?? 0) > 0.004)
    .map((c) => ({ id: c.id, nome: c.nome, tipo: c.tipo, saldo: saldoDe.get(c.id) ?? 0 }))
    .sort((a, b) => Math.abs(b.saldo) - Math.abs(a.saldo) || comparar(a.nome, b.nome));

  // Série: saldo antes do 1º dia + o que entrou e saiu em cada dia (baixas, transferências e saldo inicial)
  const fim = menor(dias[dias.length - 1], hoje);
  const delta = new Map<string, number>();
  const somar = (d: string, v: number) => delta.set(d, (delta.get(d) ?? 0) + v);
  if (dias[0] <= fim) {
    const [mov, transf] = await Promise.all([
      trx
        .selectFrom('parcelaBaixas as b')
        .innerJoin('lancamentoParcelas as p', 'p.id', 'b.parcelaId')
        .innerJoin('lancamentos as l', 'l.id', 'p.lancamentoId')
        .select(['b.data', 'b.contaId', 'l.tipo'])
        .select((eb) => eb.fn.sum<string>(sql`b.valor + b.juros + b.multa - b.desconto`).as('total'))
        .where('b.data', '>=', dias[0])
        .where('b.data', '<=', fim)
        .groupBy(['b.data', 'b.contaId', 'l.tipo'])
        .execute(),
      trx.selectFrom('transferencias').select(['data', 'contaOrigemId', 'contaDestinoId', 'valor']).where('data', '>=', dias[0]).where('data', '<=', fim).execute(),
    ]);
    for (const m of mov) if (ids.has(m.contaId)) somar(String(m.data), m.tipo === 'receita' ? num(m.total) : -num(m.total));
    for (const t of transf) {
      if (ids.has(t.contaDestinoId)) somar(String(t.data), num(t.valor));
      if (ids.has(t.contaOrigemId)) somar(String(t.data), -num(t.valor));
    }
    // Saldo inicial vale a partir do dia de início da conta (saldosAntes: início antes da data)
    for (const c of contas) {
      const inicio = String(c.inicioLancamentos);
      if (inicio >= dias[0] && inicio <= fim) somar(inicio, num(c.saldoInicial));
    }
  }
  let saldo = antes.filter((s) => ids.has(s.contaId)).reduce((s, x) => s + x.saldo, 0);
  const serie = dias.map((data) => {
    if (data > hoje) return { data, saldo: null };
    saldo += delta.get(data) ?? 0;
    return { data, saldo: r2(saldo) };
  });
  const inicial = r2(antes.filter((s) => ids.has(s.contaId)).reduce((s, x) => s + x.saldo, 0));
  return { total: r2(lista.reduce((s, c) => s + c.saldo, 0)), inicial, contas: lista, serie };
}

/* ============================== Últimas vendas ============================== */

type DadosPdvResumo = { cliente?: string };

async function ultimasVendas(trx: Trx, ate: string, limite: number) {
  const [pdv, ordens] = await Promise.all([
    trx
      .selectFrom('vendasPdv')
      .select(['id', 'numero', 'clienteId', 'total', 'criadoEm', 'dados'])
      .where('criadoEm', '<', new Date(`${somarDias(ate, 1)}T00:00:00-03:00`))
      .where('nfce', '<>', 'cancelada')
      .orderBy('criadoEm', 'desc')
      .limit(limite)
      .execute(),
    trx
      .selectFrom('ordensServico')
      .select(['id', 'numero', 'clienteId', 'dataConclusao', 'dados'])
      .where('situacao', '=', 'concluida')
      .where('receitaId', 'is not', null)
      .where('dataConclusao', '<=', ate)
      .orderBy('dataConclusao', 'desc')
      .orderBy('numero', 'desc')
      .limit(limite)
      .execute(),
  ]);
  const pessoas = await nomesPessoas(trx, [...pdv.map((v) => v.clienteId), ...ordens.map((o) => o.clienteId)]);
  const brasilia = (d: Date) => new Date(d.getTime() - 3 * 3_600_000).toISOString();
  return [
    ...pdv.map((v) => ({
      id: v.id,
      origem: 'pdv' as const,
      numero: v.numero,
      cliente: (v.clienteId && pessoas.get(v.clienteId)) || (v.dados as DadosPdvResumo).cliente?.trim() || 'Consumidor não informado',
      valor: num(v.total),
      data: brasilia(v.criadoEm).slice(0, 10),
      hora: brasilia(v.criadoEm).slice(11, 16),
    })),
    ...ordens.map((o) => ({
      id: o.id,
      origem: 'os' as const,
      numero: o.numero,
      cliente: (o.clienteId && pessoas.get(o.clienteId)) || (o.dados as DadosOs).clienteNome?.trim() || NAO_INFORMADO,
      valor: totaisOs(o.dados as DadosOs).liquido,
      data: String(o.dataConclusao),
      hora: null as string | null,
    })),
  ]
    .sort((a, b) => b.data.localeCompare(a.data) || (b.hora ?? '').localeCompare(a.hora ?? '') || b.numero - a.numero)
    .slice(0, limite);
}

/* ============================== A receber / a pagar ============================== */

async function vencimentos(trx: Trx, hoje: string) {
  const semana = somarDias(hoje, 7);
  const [vencidas, proximas] = await Promise.all([carregarParcelas(trx, { vencidasEmAbertoAntes: hoje }), carregarParcelas(trx, { de: hoje, ate: semana })]);
  const abertas = [...vencidas, ...proximas].map((p) => ({ p, s: saldoParcela(p, hoje) })).filter((x) => x.s.aberto > 0.004);
  const nomes = await carregarNomes(trx, abertas.map((x) => x.p.pessoaId));
  const resumo = (tipo: 'receita' | 'despesa') => {
    const doTipo = abertas.filter((x) => x.p.tipo === tipo);
    const total = (f: (v: string) => boolean) => r2(doTipo.filter((x) => f(x.p.vencimento)).reduce((s, x) => s + x.s.aberto, 0));
    return { vencido: total((v) => v < hoje), hoje: total((v) => v === hoje), semana: total((v) => v > hoje), quantidadeVencidas: doTipo.filter((x) => x.p.vencimento < hoje).length };
  };
  const item = (x: (typeof abertas)[number]) => ({
    tipo: x.p.tipo,
    descricao: rotuloParcela(x.p),
    pessoa: x.p.pessoaId ? nomes.pessoa(x.p.pessoaId) : '',
    vencimento: x.p.vencimento,
    valor: x.s.aberto,
  });
  const grupo = (f: (v: string) => boolean, ordem: 1 | -1, limite: number) => {
    const doGrupo = abertas.filter((x) => f(x.p.vencimento)).sort((a, b) => ordem * a.p.vencimento.localeCompare(b.p.vencimento) || b.s.aberto - a.s.aberto);
    return { quantidade: doGrupo.length, itens: doGrupo.slice(0, limite).map(item) };
  };
  return {
    receber: resumo('receita'),
    pagar: resumo('despesa'),
    // Vencidas: as mais recentes primeiro (as antigas costumam ser casos já conhecidos). Até 10 linhas no cartão
    vencidas: grupo((v) => v < hoje, -1, 3),
    hoje: grupo((v) => v === hoje, 1, 3),
    proximas: grupo((v) => v > hoje, 1, 4),
  };
}

/* ============================== Painel ============================== */

export async function gerarPainel(trx: Trx, f: FiltroPainel, hoje = hojeBrasilia()) {
  const { de, ate } = f;
  const anterior = periodoAnterior(de, ate);
  const dias = diasDe(de, ate);
  const diasAnteriores = diasDe(anterior.de, anterior.ate);
  const mesFim = ate.slice(0, 7);
  // Janelas fixas ao redor do período: 6 meses (PDV × OS e fluxo) e 12 meses contra os 12 de antes (faturamento mensal)
  const meses6 = mesesEntre(somarMeses(mesFim, -5), mesFim);
  const meses12 = mesesEntre(somarMeses(mesFim, -11), mesFim);
  const inicioVendas = menor(anterior.de, `${somarMeses(mesFim, -23)}-01`);
  const inicioBaixas = menor(anterior.de, `${meses6[0]}-01`);

  const [porDia, baixas, vendas, despesas, recebimentos, saldo, ultimas, contas, padrao] = await Promise.all([
    faturamentoPorDia(trx, inicioVendas, ate),
    baixasPorDia(trx, inicioBaixas, ate),
    carregarVendas(trx, { de, ate, comCusto: true }),
    carregarFatos(trx, 'pagamento', { tipo: 'despesa', de, ate }),
    carregarBaixas(trx, { tipo: 'receita', de, ate }),
    saldoEmContas(trx, dias, hoje),
    ultimasVendas(trx, ate, 10),
    vencimentos(trx, hoje),
    clientePadrao(trx),
  ]);
  const nomes = await carregarNomes(trx, []);

  // Linha 1: faturamento, recebido e pago no período, contra o período anterior
  const faturamentoDia = (d: string) => (porDia.get(d)?.pdv ?? 0) + (porDia.get(d)?.os ?? 0);
  const faturado = (a: string, b: string) => somaDias(porDia, a, b, (x) => x.pdv + x.os);
  const quantidade = (a: string, b: string) => somaDias(porDia, a, b, (x) => x.vendas);
  const qtd = quantidade(de, ate);
  const faturamento = {
    total: faturado(de, ate),
    anterior: faturado(anterior.de, anterior.ate),
    vendas: qtd,
    ticket: qtd ? r2(faturado(de, ate) / qtd) : 0,
    serie: serieAcumulada(dias, diasAnteriores, faturamentoDia, hoje),
  };
  const recebido = {
    total: somaDias(baixas, de, ate, (x) => x.recebido),
    anterior: somaDias(baixas, anterior.de, anterior.ate, (x) => x.recebido),
    serie: serieAcumulada(dias, diasAnteriores, (d) => baixas.get(d)?.recebido ?? 0, hoje),
  };
  const pago = {
    total: somaDias(baixas, de, ate, (x) => x.pago),
    anterior: somaDias(baixas, anterior.de, anterior.ate, (x) => x.pago),
    serie: serieAcumulada(dias, diasAnteriores, (d) => baixas.get(d)?.pago ?? 0, hoje),
  };

  const doMes = <T>(mapa: Map<string, T>, mes: string, valor: (x: T) => number) => somaDias(mapa, `${mes}-01`, ultimoDia(`${mes}-01`), valor);
  const origens = meses6.map((mes) => ({ mes, pdv: doMes(porDia, mes, (x) => x.pdv), os: doMes(porDia, mes, (x) => x.os) }));
  // Faturamento mensal: meses depois do mês de hoje ficam sem valor (a linha para em hoje). O mês em andamento leva
  // também o mesmo mês do ano anterior até o mesmo dia, para a comparação ser justa (meio mês contra meio mês)
  const mesHoje = hoje.slice(0, 7);
  const vendido = (x: { pdv: number; os: number }) => x.pdv + x.os;
  const mensal = meses12.map((mes) => {
    const antes = somarMeses(mes, -12);
    return {
      mes,
      atual: mes > mesHoje ? null : doMes(porDia, mes, vendido),
      anterior: doMes(porDia, antes, vendido),
      parcial: mes === mesHoje ? { ate: hoje, anterior: somaDias(porDia, `${antes}-01`, menor(`${antes}-${hoje.slice(8)}`, ultimoDia(`${antes}-01`)), vendido) } : null,
    };
  });
  const fluxo = meses6.map((mes) => ({ mes, recebido: doMes(baixas, mes, (x) => x.recebido), pago: doMes(baixas, mes, (x) => x.pago) }));

  // Despesas pagas por categoria (o rateio já dividido) e recebimentos por forma de pagamento
  const porCategoria = new Map<string, number>();
  for (const d of despesas) porCategoria.set(nomes.categoria(d.categoriaId), (porCategoria.get(nomes.categoria(d.categoriaId)) ?? 0) + d.valor);
  const porForma = new Map<string, number>();
  for (const b of recebimentos) porForma.set(nomes.forma(b.formaId), (porForma.get(nomes.forma(b.formaId)) ?? 0) + b.total);

  // Produtos e serviços mais vendidos (valor líquido rateado por item, com o custo gravado na venda)
  const itens = new Map<string, { nome: string; tipo: 'produto' | 'servico'; quantidade: number; valor: number; custo: number }>();
  for (const v of vendas)
    for (const i of v.itens) {
      const x = itens.get(`${i.tipo}:${i.chave}`) ?? itens.set(`${i.tipo}:${i.chave}`, { nome: i.nome, tipo: i.tipo, quantidade: 0, valor: 0, custo: 0 }).get(`${i.tipo}:${i.chave}`)!;
      x.quantidade = r3(x.quantidade + i.quantidade);
      x.valor = r2(x.valor + i.liquido);
      x.custo = r2(x.custo + i.custoTotal);
    }
  const totalItens = r2(vendas.reduce((s, v) => s + v.liquido, 0));
  const produtos = [...itens.values()]
    .sort((a, b) => b.valor - a.valor || comparar(a.nome, b.nome))
    .slice(0, 6)
    .map((x) => ({ ...x, participacao: totalItens > 0 ? r2((x.valor / totalItens) * 100) : 0, margem: x.valor > 0 ? r2(((x.valor - x.custo) / x.valor) * 100) : null }));

  // Maiores clientes do período (sem o consumidor não identificado do PDV)
  const porCliente = new Map<string, { id: string; nome: string; compras: number; valor: number; ultima: string }>();
  for (const v of vendas) {
    if (!v.clienteId || v.clienteId === padrao) continue;
    const x = porCliente.get(v.clienteId) ?? porCliente.set(v.clienteId, { id: v.clienteId, nome: v.cliente, compras: 0, valor: 0, ultima: v.data }).get(v.clienteId)!;
    x.compras += 1;
    x.valor = r2(x.valor + v.liquido);
    if (v.data > x.ultima) x.ultima = v.data;
  }
  const clientes = [...porCliente.values()].sort((a, b) => b.valor - a.valor || comparar(a.nome, b.nome)).slice(0, 5);

  return {
    hoje,
    periodo: { de, ate },
    anterior,
    faturamento,
    recebido,
    pago,
    origens,
    saldo,
    despesasPorCategoria: principais([...porCategoria].map(([nome, valor]) => ({ nome, valor })), 5, 'Outras categorias'),
    produtos,
    mensal,
    fluxo,
    clientes,
    formasRecebimento: principais([...porForma].map(([nome, valor]) => ({ nome, valor })), 4, 'Outras formas'),
    ultimasVendas: ultimas,
    vencimentos: contas,
  };
}
export type Painel = Awaited<ReturnType<typeof gerarPainel>>;
