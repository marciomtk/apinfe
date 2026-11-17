import { z } from 'zod';
import type { Trx } from '../../../db/contexto.js';
import { requisicaoInvalida } from '../../../core/erros.js';
import { semAcento } from '../../municipios.js';

/*
 * Comissões da OS. Cada item (serviço ou produto) tem um responsável (usuário). Quando a OS é concluída/faturada,
 * a API grava no item o % do responsável (comissão de serviços ou de produtos, conforme o item) e o valor,
 * sobre o valor do item já com o desconto geral da OS rateado. OS concluída editada depois mantém o % gravado;
 * reaberta ou cancelada, perde a comissão (ao concluir de novo, vale o % atual do usuário).
 *
 * Meta (opcional, por tipo): o item também grava a meta vigente. No relatório, se o total do mês do responsável
 * naquele tipo (OS concluídas no mês) atingir o valor da meta, todos os itens do mês usam o % da meta.
 */

type Meta = { valor: number; percentual: number };
/** valor = comissão pelo % normal; com meta atingida no mês, o relatório recalcula pelo % da meta */
type Comissao = { percentual: number; valor: number; meta?: Meta };
export type ItemComissao = {
  id?: string;
  produtoId?: string;
  descricao?: string;
  quantidade?: number;
  valorUnitario?: number;
  responsavelId?: string;
  comissao?: Comissao;
  [k: string]: unknown;
};
type Itens = { servicos?: ItemComissao[]; produtos?: ItemComissao[]; desconto?: number; descontoTipo?: 'valor' | 'percentual' };

const r2 = (v: number) => Math.round(v * 100) / 100;
const valorItem = (i: ItemComissao) => (Number(i.quantidade) || 0) * (Number(i.valorUnitario) || 0);

/** Fração que sobra depois do desconto geral da OS (rateado igualmente entre os itens) */
function fatorDesconto(d: Itens) {
  const bruto = [...(d.servicos ?? []), ...(d.produtos ?? [])].reduce((t, i) => t + valorItem(i), 0);
  if (bruto <= 0) return 0;
  const desconto = d.descontoTipo === 'percentual' ? (bruto * (Number(d.desconto) || 0)) / 100 : Number(d.desconto) || 0;
  return Math.max(0, bruto - desconto) / bruto;
}

/**
 * Devolve os itens com a comissão calculada (OS concluída) ou sem ela (demais situações).
 * `anterior` = dados da OS como estavam gravados, para manter o % das linhas que já tinham comissão.
 */
export async function aplicarComissoes<T extends Record<string, unknown>>(trx: Trx, os: T, concluida: boolean, gravada?: Record<string, unknown>): Promise<T> {
  const d = os as Itens;
  const anterior = gravada as Itens | undefined;
  const limpar = (l?: ItemComissao[]) => l?.map(({ comissao: _c, ...i }) => i);
  if (!concluida) return { ...os, servicos: limpar(d.servicos), produtos: limpar(d.produtos) };

  const ids = [...new Set([...(d.servicos ?? []), ...(d.produtos ?? [])].map((i) => i.responsavelId).filter((x): x is string => !!x))];
  const usuarios = ids.length
    ? await trx
        .selectFrom('usuarios')
        .select(['id', 'comissaoProdutos', 'comissaoServicos', 'metaServicosAtiva', 'metaServicosValor', 'metaServicosComissao', 'metaProdutosAtiva', 'metaProdutosValor', 'metaProdutosComissao'])
        .where('id', 'in', ids)
        .execute()
    : [];
  const fator = fatorDesconto(d);

  const calcular = (lista: ItemComissao[] | undefined, antes: ItemComissao[] | undefined, tipo: 'produtos' | 'servicos') =>
    lista?.map((item) => {
      const { comissao: _c, ...i } = item;
      const u = usuarios.find((x) => x.id === i.responsavelId);
      if (!u) return i;
      const ja = antes?.find((a) => a.id === i.id && a.responsavelId === i.responsavelId && a.comissao)?.comissao;
      const produto = tipo === 'produtos';
      const metaAtual: Meta | undefined = (produto ? u.metaProdutosAtiva : u.metaServicosAtiva)
        ? { valor: Number(produto ? u.metaProdutosValor : u.metaServicosValor), percentual: Number(produto ? u.metaProdutosComissao : u.metaServicosComissao) }
        : undefined;
      const percentual = ja ? ja.percentual : Number(produto ? u.comissaoProdutos : u.comissaoServicos);
      const meta = ja ? ja.meta : metaAtual;
      if (!percentual && !meta?.percentual) return i;
      return { ...i, comissao: { percentual, valor: r2((valorItem(i) * fator * percentual) / 100), ...(meta && { meta }) } };
    });

  return { ...os, servicos: calcular(d.servicos, anterior?.servicos, 'servicos'), produtos: calcular(d.produtos, anterior?.produtos, 'produtos') };
}

/** Usuários que podem ser responsáveis por itens da OS (ativos); `busca` filtra por nome ou login, sem acento */
export async function listarResponsaveis(trx: Trx, busca = '') {
  const lista = await trx.selectFrom('usuarios').select(['id', 'nome', 'usuario']).where('ativo', '=', true).orderBy('nome').execute();
  const termo = semAcento(busca.trim());
  return lista.filter((u) => !termo || semAcento(`${u.nome} ${u.usuario}`).includes(termo)).map(({ id, nome }) => ({ id, nome }));
}

/* ---------- Relatório ---------- */

const zData = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'Data inválida');
export const zFiltroComissoes = z.object({ de: zData, ate: zData, usuarioId: z.string().uuid().optional() });

/** Primeiro e último dia do mês de uma data aaaa-mm-dd */
const inicioMes = (d: string) => `${d.slice(0, 7)}-01`;
function fimMes(d: string) {
  const [a, m] = d.split('-').map(Number);
  return `${d.slice(0, 7)}-${String(new Date(a, m, 0).getDate()).padStart(2, '0')}`;
}

/**
 * Comissões das OS concluídas no período (pela data de conclusão), por responsável, com os itens.
 * A meta é mensal: o total do mês é somado com o mês inteiro, mesmo que o período pegue só parte dele.
 */
export async function relatorioComissoes(trx: Trx, f: z.infer<typeof zFiltroComissoes>) {
  if (f.de > f.ate) throw requisicaoInvalida('A data inicial é maior que a final', { de: 'Data inicial maior que a final' });
  const ordens = await trx
    .selectFrom('ordensServico')
    .select(['id', 'numero', 'dataConclusao', 'dados'])
    .where('situacao', '=', 'concluida')
    .where('dataConclusao', '>=', inicioMes(f.de))
    .where('dataConclusao', '<=', fimMes(f.ate))
    .orderBy('dataConclusao')
    .orderBy('numero')
    .execute();
  const usuarios = await trx.selectFrom('usuarios').select(['id', 'nome']).execute();

  type Tipo = 'servico' | 'produto';
  type Bruto = { os: (typeof ordens)[number]; cliente: string; tipo: Tipo; item: ItemComissao & { comissao: Comissao; responsavelId: string }; base: number; mes: string };
  const brutos: Bruto[] = [];
  for (const os of ordens) {
    const d = os.dados as Itens & { clienteNome?: string };
    const fator = fatorDesconto(d);
    for (const [tipo, lista] of [['servico', d.servicos], ['produto', d.produtos]] as const)
      for (const i of lista ?? [])
        if (i.comissao && i.responsavelId && (!f.usuarioId || i.responsavelId === f.usuarioId))
          brutos.push({ os, cliente: d.clienteNome ?? '', tipo, item: i as Bruto['item'], base: r2(valorItem(i) * fator), mes: String(os.dataConclusao).slice(0, 7) });
  }

  // Total do mês por responsável e tipo (para a meta)
  const chaveMes = (b: Bruto) => `${b.item.responsavelId}|${b.tipo}|${b.mes}`;
  const totalMes = new Map<string, number>();
  for (const b of brutos) totalMes.set(chaveMes(b), r2((totalMes.get(chaveMes(b)) ?? 0) + b.base));

  type Linha = {
    osId: string;
    osNumero: number;
    data: string;
    cliente: string;
    tipo: Tipo;
    descricao: string;
    produtoId: string | null;
    quantidade: number;
    base: number;
    percentual: number;
    comissao: number;
    metaAtingida: boolean;
  };
  type MetaMes = { mes: string; tipo: Tipo; total: number; meta: number; percentual: number; atingida: boolean };
  const porUsuario = new Map<
    string,
    { usuarioId: string; nome: string; baseServicos: number; comissaoServicos: number; baseProdutos: number; comissaoProdutos: number; itens: Linha[]; metas: MetaMes[] }
  >();

  for (const b of brutos) {
    const data = String(b.os.dataConclusao).slice(0, 10);
    if (data < f.de || data > f.ate) continue; // fora do período: só entrou na soma do mês
    const { item: i } = b;
    let g = porUsuario.get(i.responsavelId);
    if (!g) {
      g = {
        usuarioId: i.responsavelId,
        nome: usuarios.find((u) => u.id === i.responsavelId)?.nome ?? 'Usuário excluído',
        baseServicos: 0,
        comissaoServicos: 0,
        baseProdutos: 0,
        comissaoProdutos: 0,
        itens: [],
        metas: [],
      };
      porUsuario.set(i.responsavelId, g);
    }
    const total = totalMes.get(chaveMes(b)) ?? 0;
    const meta = i.comissao.meta;
    const metaAtingida = !!meta && meta.valor > 0 && total >= meta.valor;
    const percentual = metaAtingida ? meta!.percentual : i.comissao.percentual;
    const comissao = metaAtingida ? r2((b.base * percentual) / 100) : i.comissao.valor;
    if (meta && !g.metas.some((m) => m.mes === b.mes && m.tipo === b.tipo))
      g.metas.push({ mes: b.mes, tipo: b.tipo, total, meta: meta.valor, percentual: meta.percentual, atingida: metaAtingida });
    if (b.tipo === 'servico') {
      g.baseServicos = r2(g.baseServicos + b.base);
      g.comissaoServicos = r2(g.comissaoServicos + comissao);
    } else {
      g.baseProdutos = r2(g.baseProdutos + b.base);
      g.comissaoProdutos = r2(g.comissaoProdutos + comissao);
    }
    g.itens.push({
      osId: b.os.id,
      osNumero: b.os.numero,
      data,
      cliente: b.cliente,
      tipo: b.tipo,
      descricao: i.descricao ?? '',
      produtoId: i.produtoId || null,
      quantidade: Number(i.quantidade) || 0,
      base: b.base,
      percentual,
      comissao,
      metaAtingida,
    });
  }
  return [...porUsuario.values()].sort((a, b) => a.nome.localeCompare(b.nome, 'pt-BR'));
}
