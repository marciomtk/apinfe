import type { Trx } from '../../../db/contexto.js';
import { naoEncontrado } from '../../../core/erros.js';
import { hojeBrasilia } from './calendario.js';
import { comparar, dataBr, num, r2, r3, SEM_AGRUPAR, soma, type Ctx, type FiltroRelatorio, type Gerador, type Linha, type Relatorio } from './base.js';

/*
 * Relatórios de Estoque, no formato da base (relatorios/base.ts). A Curva ABC (que sai das vendas) fica em vendas.ts.
 *
 * Posição de estoque: o saldo de HOJE de cada produto que controla estoque — produto simples, matéria-prima e uso e
 * consumo; com variação, cada linha da grade. Kit não tem saldo próprio (sai dos componentes) e produto que não
 * controla estoque (consome a ficha técnica) não entra. O sistema não reserva estoque: o disponível é o total.
 * Valor em estoque = saldo × custo médio; valor de venda = saldo × preço (saldo negativo não vale nada).
 */

const TIPO: Record<string, string> = { simples: 'Produto', variacao: 'Variação', 'materia-prima': 'Matéria-prima', 'uso-consumo': 'Uso e consumo' };
const SEM_CATEGORIA = 'Sem categoria';
const SEM_MARCA = 'Sem marca';

/** "Unidade (UN)" → "UN" */
const sigla = (u: string) => u.match(/\(([^)]+)\)\s*$/)?.[1] ?? u;

function situacao(estoque: number, minimo: number | null, maximo: number | null) {
  if (estoque < 0) return 'Negativo';
  if (estoque === 0) return 'Sem estoque';
  if (minimo !== null && estoque < minimo) return 'Abaixo do mínimo';
  if (maximo !== null && estoque > maximo) return 'Acima do máximo';
  return 'Normal';
}

const nulo = (v: string | null) => (v === null ? null : num(v));

/** Posição de estoque: saldo, mínimo e máximo, situação, custo médio e o valor do estoque de cada produto */
async function posicaoEstoque(c: Ctx, chave: string, titulo: string): Promise<Relatorio> {
  const [produtos, grade, opcoes, categorias, marcas] = await Promise.all([
    c.trx
      .selectFrom('estoqueProdutos')
      .select(['id', 'codigo', 'nome', 'formato', 'valor', 'estoque', 'ativo', 'unidade', 'categoriaId', 'marcaId', 'custoMedio', 'estoqueMinimo', 'estoqueMaximo'])
      .where('formato', '<>', 'kit')
      .where('controlaEstoque', '=', true)
      .execute(),
    c.trx.selectFrom('estoqueProdutoGrade').select(['id', 'produtoId', 'opcao1Id', 'opcao2Id', 'valor', 'estoque', 'custoMedio', 'ativo']).execute(),
    c.trx.selectFrom('estoqueVariacaoOpcoes').select(['id', 'nome']).execute(),
    c.trx.selectFrom('estoqueCategorias').select(['id', 'nome']).execute(),
    c.trx.selectFrom('estoqueMarcas').select(['id', 'nome']).execute(),
  ]);
  const nomeOpcao = new Map(opcoes.map((o) => [o.id, o.nome]));
  const nomeCategoria = new Map(categorias.map((x) => [x.id, x.nome]));
  const nomeMarca = new Map(marcas.map((x) => [x.id, x.nome]));
  const linhaDeGrade = new Map<string, typeof grade>();
  for (const g of grade) linhaDeGrade.set(g.produtoId, [...(linhaDeGrade.get(g.produtoId) ?? []), g]);

  const linhas: Linha[] = [];
  const incluir = (p: (typeof produtos)[number], nome: string, ativo: boolean, saldo: number, custo: number | null, preco: number, minimo: number | null, maximo: number | null) => {
    // Inativo só aparece se ainda tem saldo (é dinheiro parado)
    if (!ativo && saldo === 0) return;
    const positivo = Math.max(0, saldo);
    linhas.push({
      codigo: String(p.codigo),
      produto: ativo ? nome : `${nome} (inativo)`,
      tipo: TIPO[p.formato] ?? p.formato,
      categoria: (p.categoriaId && nomeCategoria.get(p.categoriaId)) || SEM_CATEGORIA,
      marca: (p.marcaId && nomeMarca.get(p.marcaId)) || SEM_MARCA,
      unidade: sigla(p.unidade || ''),
      estoque: saldo,
      minimo,
      maximo,
      situacao: situacao(saldo, minimo, maximo),
      custo,
      valorCusto: r2(positivo * (custo ?? 0)),
      preco,
      valorVenda: r2(positivo * preco),
    });
  };
  for (const p of produtos) {
    if (p.formato === 'variacao') {
      // Cada linha da grade tem o próprio saldo, custo e preço (sem mínimo/máximo: o mínimo é do produto sem variação)
      for (const g of linhaDeGrade.get(p.id) ?? []) {
        const combinacao = [g.opcao1Id, g.opcao2Id].filter((x): x is string => !!x).map((id) => nomeOpcao.get(id) ?? '?');
        incluir(p, `${p.nome} - ${combinacao.join(' / ')}`, p.ativo && g.ativo, r3(num(g.estoque)), nulo(g.custoMedio), num(g.valor), null, null);
      }
    } else incluir(p, p.nome, p.ativo, r3(num(p.estoque)), nulo(p.custoMedio), num(p.valor), nulo(p.estoqueMinimo), nulo(p.estoqueMaximo));
  }
  linhas.sort((a, b) => comparar(String(a.produto), String(b.produto)));

  // Gráfico: valor em estoque (custo) por categoria
  const porCategoria = new Map<string, number>();
  for (const l of linhas) porCategoria.set(String(l.categoria), r2((porCategoria.get(String(l.categoria)) ?? 0) + num(l.valorCusto)));
  const quantas = (s: string) => linhas.filter((l) => l.situacao === s).length;

  return {
    chave,
    titulo,
    info: [
      ['Posição em', dataBr(c.hoje)],
      ['Produtos', 'Os que controlam estoque (kit e produto sem controle de estoque não entram)'],
    ],
    colunas: [
      { chave: 'codigo', titulo: 'Código', tipo: 'texto' },
      { chave: 'produto', titulo: 'Produto', tipo: 'texto' },
      { chave: 'categoria', titulo: 'Categoria', tipo: 'texto' },
      { chave: 'unidade', titulo: 'Un.', tipo: 'texto' },
      { chave: 'estoque', titulo: 'Estoque', tipo: 'quantidade' },
      { chave: 'minimo', titulo: 'Mínimo', tipo: 'quantidade' },
      { chave: 'maximo', titulo: 'Máximo', tipo: 'quantidade' },
      { chave: 'situacao', titulo: 'Situação', tipo: 'texto' },
      { chave: 'custo', titulo: 'Custo médio (R$)', tipo: 'moeda' },
      { chave: 'valorCusto', titulo: 'Valor em estoque (R$)', tipo: 'moeda', soma: true },
      { chave: 'valorVenda', titulo: 'Valor de venda (R$)', tipo: 'moeda', soma: true },
    ],
    linhas,
    agrupamentos: [SEM_AGRUPAR, { chave: 'categoria', titulo: 'Categoria' }, { chave: 'situacao', titulo: 'Situação' }, { chave: 'tipo', titulo: 'Tipo' }, { chave: 'marca', titulo: 'Marca' }],
    destaques: [
      { rotulo: 'Produtos', valor: linhas.length, tipo: 'inteiro' },
      { rotulo: 'Valor em estoque (custo)', valor: soma(linhas, 'valorCusto'), tipo: 'moeda' },
      { rotulo: 'Valor de venda', valor: soma(linhas, 'valorVenda'), tipo: 'moeda', tom: 'entrada' },
      { rotulo: 'Abaixo do mínimo', valor: quantas('Abaixo do mínimo'), tipo: 'inteiro', tom: 'alerta' },
      { rotulo: 'Sem estoque ou negativo', valor: quantas('Sem estoque') + quantas('Negativo'), tipo: 'inteiro', tom: 'alerta' },
    ],
    grafico: {
      tipo: 'barras',
      rotulo: 'categoria',
      valor: 'valorCusto',
      linhas: [...porCategoria.entries()].filter(([, v]) => v > 0).map(([categoria, valorCusto]) => ({ categoria, valorCusto })),
    },
    vazio: 'Nenhum produto que controla estoque.',
  };
}

/* ============================== Catálogo ============================== */

/** Os relatórios de Estoque (a Curva ABC está em vendas.ts): chave = endereço da tela; título = nome no catálogo */
export const RELATORIOS_ESTOQUE: { chave: string; titulo: string; gerar: Gerador }[] = [{ chave: 'posicao-de-estoque', titulo: 'Posição de estoque', gerar: posicaoEstoque }];

/** Gera o relatório de Estoque `chave` (hoje = data de Brasília) */
export async function gerarRelatorioEstoque(trx: Trx, chave: string, f: FiltroRelatorio, hoje = hojeBrasilia()): Promise<Relatorio> {
  const def = RELATORIOS_ESTOQUE.find((r) => r.chave === chave);
  if (!def) throw naoEncontrado('Relatório não encontrado');
  return def.gerar({ trx, f, hoje }, def.chave, def.titulo);
}
