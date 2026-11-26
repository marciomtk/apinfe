import { jsPDF } from 'jspdf';
import { autoTable, type CellHookData } from 'jspdf-autotable';
import type { Trx } from '../../../db/contexto.js';
import { relatorioComissoes } from '../ordensServico/comissoes.js';
import { hojeBrasilia } from './calendario.js';
import { ESTRUTURA_DRE, SEM_CENTRO, fatosDre, fatosDreCaixa, mesAnterior, mesesEntre, rotuloMes, somaDre, type FatoDre } from './dre.js';
import { gerarRelatorioCompras, RELATORIOS_COMPRAS } from './compras.js';
import { gerarRelatorioEstoque, RELATORIOS_ESTOQUE } from './estoque.js';
import { colunasVisiveis, type Coluna, type Destaque, type Linha, type Relatorio } from './base.js';
import { gerarRelatorioFinanceiro, RELATORIOS_FINANCEIROS } from './financeiro.js';
import { gerarRelatorioVendas, RELATORIOS_VENDAS } from './vendas.js';

/*
 * Relatórios que o agendador sabe gerar no servidor (PDF A4 no padrão de impressão do ERP: cabeçalho com a
 * empresa e o período; rodapé com o usuário, "Rinocode ERP" e a data/hora em cada página).
 */

export interface RelatorioAgendavel {
  chave: string;
  nome: string;
  /** Tipos de período que o relatório aceita (o 1º é o padrão) */
  tiposPeriodo: { chave: string; nome: string }[];
  /** Só o administrador pode agendar (o relatório é restrito na tela) */
  soAdministrador?: boolean;
}

export const RELATORIOS_AGENDAVEIS: RelatorioAgendavel[] = [
  { chave: 'dre-analise', nome: 'DRE com análise vertical e horizontal', tiposPeriodo: [{ chave: 'competencia', nome: 'Competência' }] },
  { chave: 'dre-gerencial', nome: 'DRE Gerencial', tiposPeriodo: [{ chave: 'competencia', nome: 'Competência' }] },
  { chave: 'dre-centros', nome: 'DRE por centros de custo', tiposPeriodo: [{ chave: 'competencia', nome: 'Competência' }] },
  { chave: 'comissoes', nome: 'Comissões por usuário', tiposPeriodo: [{ chave: 'conclusao', nome: 'Conclusão da OS' }], soAdministrador: true },
  // Visão de caixa: o DRE pela data do pagamento/recebimento (mesmos nomes do catálogo)
  { chave: 'caixa-gerencial', nome: 'Análise de resultados por mês: visão caixa', tiposPeriodo: [{ chave: 'pagamento', nome: 'Data do pagamento' }] },
  { chave: 'caixa-analise', nome: 'Análise de resultados com análise vertical e horizontal: visão caixa', tiposPeriodo: [{ chave: 'pagamento', nome: 'Data do pagamento' }] },
  { chave: 'caixa-centros', nome: 'Análise de resultados por centro de custo: visão caixa', tiposPeriodo: [{ chave: 'pagamento', nome: 'Data do pagamento' }] },
  // Análise financeira (relatorios/financeiro.ts): os de tabela; os gráficos ficam só na tela
  ...(
    [
      ['analise-de-pagamentos', 'pagamento', 'Data do pagamento'],
      ['analise-de-recebimentos', 'recebimento', 'Data do recebimento'],
      ['analise-de-inadimplentes', 'vencimento', 'Vencimento'],
      ['analise-por-categorias', 'vencimento', 'Vencimento'],
      ['analise-por-centros-de-custo', 'vencimento', 'Vencimento'],
      ['relacao-de-contas-a-receber-pagar', 'vencimento', 'Vencimento'],
      ['relacao-de-lancamentos-no-caixa', 'movimento', 'Data do movimento'],
      ['relacao-de-lancamentos-por-categorias-e-centros-de-custo', 'competencia', 'Competência'],
      ['relacao-detalhada-de-recebimentos-e-pagamentos', 'pagamento', 'Data do pagamento ou recebimento'],
      ['situacao-financeira-por-vendedores', 'venda', 'Data da venda'],
    ] as const
  ).map(([chave, tipo, nome]) => ({ chave, nome: RELATORIOS_FINANCEIROS.find((r) => r.chave === chave)!.titulo, tiposPeriodo: [{ chave: tipo, nome }] })),
  // Vendas (relatorios/vendas.ts): os de tabela com período (Clientes sem vendas e Relação de clientes não usam período)
  ...(
    [
      ['total-de-vendas-por-mes', 'venda', 'Data da venda'],
      ['relacao-detalhada-das-vendas', 'venda', 'Data da venda'],
      ['relacao-detalhada-de-produtos-vendidos', 'venda', 'Data da venda'],
      ['relacao-detalhada-de-servicos-prestados', 'conclusao', 'Conclusão da OS'],
      ['analise-das-vendas-por-cliente', 'venda', 'Data da venda'],
      ['analise-das-vendas-por-vendedor', 'venda', 'Data da venda'],
      ['situacao-dos-orcamentos', 'orcamento', 'Data do orçamento'],
      ['situacao-financeira-por-cliente-e-servico', 'conclusao', 'Conclusão da OS'],
      ['curva-abc', 'venda', 'Data da venda'],
      ['analise-do-custo-da-mercadoria-vendida-cmv', 'venda', 'Data da venda'],
      ['situacao-de-custo-margem-e-lucro-por-mes', 'venda', 'Data da venda'],
    ] as const
  ).map(([chave, tipo, nome]) => ({ chave, nome: RELATORIOS_VENDAS.find((r) => r.chave === chave)!.titulo, tiposPeriodo: [{ chave: tipo, nome }] })),
  // Compras (relatorios/compras.ts): os de tabela (o gráfico por mês fica só na tela)
  ...(['compras-por-categoria-financeira-e-produto', 'relacao-detalhada-das-compras', 'relacao-detalhada-dos-produtos-comprados'] as const).map((chave) => ({
    chave,
    nome: RELATORIOS_COMPRAS.find((r) => r.chave === chave)!.titulo,
    tiposPeriodo: [{ chave: 'compra', nome: 'Data da compra' }],
  })),
  // Estoque (relatorios/estoque.ts): os do extrato (a posição de estoque é a de hoje, sem período)
  ...(['giro-de-estoque', 'historico-de-movimentacoes'] as const).map((chave) => ({
    chave,
    nome: RELATORIOS_ESTOQUE.find((r) => r.chave === chave)!.titulo,
    tiposPeriodo: [{ chave: 'movimentacao', nome: 'Data da movimentação' }],
  })),
];
export const relatorioAgendavel = (chave: string) => RELATORIOS_AGENDAVEIS.find((r) => r.chave === chave);

/** CNPJ/CPF com máscara (só dígitos na base) */
const mascaraDocumento = (d: string) =>
  d.length === 14 ? d.replace(/^(\d{2})(\d{3})(\d{3})(\d{4})(\d{2})$/, '$1.$2.$3/$4-$5') : d.length === 11 ? d.replace(/^(\d{3})(\d{3})(\d{3})(\d{2})$/, '$1.$2.$3-$4') : d;
const brl = (n: number) => n.toLocaleString('pt-BR', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
const pct = (n: number) => `${brl(n * 100)}%`;
const dataBr = (iso: string) => iso.slice(0, 10).split('-').reverse().join('/');
const agoraBr = () => {
  const d = new Date(Date.now() - 3 * 3_600_000).toISOString();
  return `${dataBr(d)} ${d.slice(11, 16)}`;
};

export interface Contexto {
  empresa: string;
  documento: string;
  /** Logotipo da empresa (data URL PNG/JPEG), se houver */
  logo?: string | null;
  usuario: string;
  de: string;
  ate: string;
}

function novoDoc(paisagem: boolean) {
  return new jsPDF({ unit: 'pt', format: 'a4', orientation: paisagem ? 'landscape' : 'portrait' });
}

/*
 * Mesmo layout da impressão A4 do sistema (impressaoCaixa.ts / impressaoComissoes.ts no front):
 * logo + título + "empresa · CNPJ/CPF" com linha grossa; informações em 3 colunas; quadro do total;
 * seções com título sublinhado; tabelas com cabeçalho cinza; rodapé "Usuário logado · Rinocode ERP · data".
 */
const M = 40;
const TEXTO = '#111111';
const CINZA = '#555555';
/** Valor negativo: o mesmo vermelho da impressão do ERP (utils/relatorioA4.ts) */
const NEGATIVO = '#c62828';

/** Cabeçalho e as informações (rótulo cinza em cima, valor embaixo); devolve o y para continuar */
function cabecalho(doc: jsPDF, titulo: string, c: Contexto, infos: [string, string][]) {
  const L = doc.internal.pageSize.getWidth();
  let x = M;
  if (c.logo && /^data:image\/(png|jpeg);base64,/.test(c.logo)) {
    try {
      const p = doc.getImageProperties(c.logo);
      const esc = Math.min(48 / p.width, 48 / p.height);
      doc.addImage(c.logo, c.logo.startsWith('data:image/png') ? 'PNG' : 'JPEG', M, 24 + (48 - p.height * esc) / 2, p.width * esc, p.height * esc);
      x = M + 60;
    } catch {
      // imagem inválida: segue sem o logo
    }
  }
  doc.setTextColor(TEXTO);
  doc.setFont('helvetica', 'bold');
  doc.setFontSize(13.5);
  doc.text(titulo, x, 44);
  doc.setFont('helvetica', 'normal');
  doc.setFontSize(9);
  doc.setTextColor(CINZA);
  doc.text(`${c.empresa}${c.documento ? ` · CNPJ/CPF ${mascaraDocumento(c.documento)}` : ''}`, x, 58);
  doc.setDrawColor(TEXTO);
  doc.setLineWidth(1.5);
  doc.line(M, 80, L - M, 80);
  // Informações em 3 colunas
  const col = (L - 2 * M) / 3;
  infos.forEach(([rotulo, valor], i) => {
    const cx = M + (i % 3) * col;
    const cy = 98 + Math.floor(i / 3) * 26;
    doc.setFontSize(8);
    doc.setTextColor(CINZA);
    doc.text(rotulo, cx, cy);
    doc.setFontSize(9);
    doc.setTextColor(TEXTO);
    doc.text(valor, cx, cy + 11);
  });
  return 98 + Math.ceil(infos.length / 3) * 26 + 4;
}

/** Quadro com borda: rótulo à esquerda e valor à direita, em negrito (como o "Total do caixa") */
function quadroTotal(doc: jsPDF, y: number, rotulo: string, valor: string) {
  const L = doc.internal.pageSize.getWidth();
  doc.setDrawColor(TEXTO);
  doc.setLineWidth(0.8);
  doc.rect(M, y, L - 2 * M, 24);
  doc.setFont('helvetica', 'bold');
  doc.setFontSize(10.5);
  doc.setTextColor(TEXTO);
  doc.text(rotulo, M + 8, y + 16);
  doc.text(valor, L - M - 8, y + 16, { align: 'right' });
  return y + 24;
}

/** Título de seção (h2) com o valor à direita e linha embaixo; quebra a página se faltar espaço */
function tituloSecao(doc: jsPDF, y: number, titulo: string, valor = '') {
  const L = doc.internal.pageSize.getWidth();
  if (y > doc.internal.pageSize.getHeight() - 120) {
    doc.addPage();
    y = 40;
  }
  doc.setFont('helvetica', 'bold');
  doc.setFontSize(10.5);
  doc.setTextColor(TEXTO);
  doc.text(titulo, M, y + 12);
  if (valor) doc.text(valor, L - M, y + 12, { align: 'right' });
  doc.setLineWidth(0.8);
  doc.line(M, y + 17, L - M, y + 17);
  return y + 24;
}

/** Rodapé padrão em todas as páginas */
function rodape(doc: jsPDF, c: Contexto) {
  const L = doc.internal.pageSize.getWidth();
  const H = doc.internal.pageSize.getHeight();
  const quando = agoraBr();
  for (let p = 1; p <= doc.getNumberOfPages(); p++) {
    doc.setPage(p);
    doc.setFontSize(7.5);
    doc.setTextColor(CINZA);
    doc.setFont('helvetica', 'normal');
    doc.text(`Usuário logado: ${c.usuario}`, M, H - 14);
    doc.text(quando, L - M, H - 14, { align: 'right' });
    doc.setFont('helvetica', 'bold');
    doc.text('Rinocode ERP', L / 2, H - 14, { align: 'center' });
  }
}

const estiloTabela = {
  theme: 'plain' as const,
  styles: { font: 'helvetica', fontSize: 8, cellPadding: { top: 3, right: 4, bottom: 3, left: 4 }, textColor: TEXTO, lineColor: '#dddddd', lineWidth: { bottom: 0.6 } },
  // Mesmo cabeçalho das tabelas da impressão A4 do sistema (front: COR_CABECALHO em utils/relatorioA4.ts)
  headStyles: { fillColor: '#404040', textColor: '#ffffff', fontStyle: 'bold' as const, fontSize: 7.5 },
  margin: { left: M, right: M, bottom: 34, top: 40 },
};

/* ---------------- DRE ---------------- */

type ModoDre = 'analise' | 'gerencial' | 'centros';

/**
 * `fatosBase` pode trazer o mês anterior ao período (base da análise horizontal);
 * as colunas e os totais usam só os meses do período.
 */
function pdfDre(doc: jsPDF, modo: ModoDre, titulo: string, fatosBase: FatoDre[], c: Contexto, rotuloPeriodo = 'Período (competência)') {
  const y = cabecalho(doc, titulo, c, [
    [rotuloPeriodo, `${dataBr(c.de)} a ${dataBr(c.ate)}`],
    ['Envio automático', 'Agendador de relatórios'],
    ['Impresso em', agoraBr()],
  ]);
  const meses = mesesEntre(c.de, c.ate);
  const fatos = fatosBase.filter((f) => meses.includes(f.mes));
  const noMes = (m: string) => (f: FatoDre) => f.mes === m;
  const centros = [...new Set(fatos.map((f) => f.centro))].sort((a, b) => (a === SEM_CENTRO ? 1 : b === SEM_CENTRO ? -1 : a.localeCompare(b, 'pt-BR')));
  const colCentros = centros.length ? centros : [SEM_CENTRO];
  const receitaBruta = (m: string) => somaDre(fatos, '01T', noMes(m));

  const celulas = (codigo: string, pred: (f: FatoDre) => boolean): string[] => {
    const s = (p: (f: FatoDre) => boolean) => somaDre(fatos, codigo, (f) => p(f) && pred(f));
    if (modo === 'centros') return [...colCentros.map((ct) => brl(s((f) => f.centro === ct))), brl(s(() => true))];
    const porMes = meses.flatMap((m) => {
      const v = s(noMes(m));
      if (modo !== 'analise') return [brl(v)];
      const rb = receitaBruta(m);
      // AH como na tela: sobre o mês anterior do calendário (mesmo fora do período); sem valor nele, "—"
      const antes = somaDre(fatosBase, codigo, (f) => f.mes === mesAnterior(m) && pred(f));
      return [brl(v), pct(rb ? v / rb : 0), Math.abs(antes) < 0.005 ? '—' : pct((v - antes) / Math.abs(antes))];
    });
    // Mais de um mês: coluna com o total do período
    return meses.length > 1 && modo === 'gerencial' ? [...porMes, brl(s(() => true))] : porMes;
  };

  const cab =
    modo === 'centros'
      ? ['', ...colCentros, 'Total']
      : ['', ...meses.flatMap((m) => (modo === 'analise' ? [`${rotuloMes(m)} Valor`, 'AV %', 'AH %'] : [rotuloMes(m)])), ...(meses.length > 1 && modo === 'gerencial' ? ['Total'] : [])];

  type Linha = { rotulo: string; tipo: 'grupo' | 'sub' | 'folha' | 'total'; valores: string[] };
  const linhas: Linha[] = [];
  for (const l of ESTRUTURA_DRE) {
    linhas.push({ rotulo: l.nome, tipo: l.total ? 'total' : 'grupo', valores: celulas(l.codigo, () => true) });
    if (l.total) continue;
    for (const s of l.subgrupos ?? []) {
      linhas.push({ rotulo: `   ${s.nome}`, tipo: 'sub', valores: celulas(s.codigo, () => true) });
      if (modo === 'centros') {
        for (const m of meses) linhas.push({ rotulo: `      ${rotuloMes(m)}`, tipo: 'folha', valores: celulas(s.codigo, noMes(m)) });
      } else {
        // Uma linha por categoria (pelo id); nome repetido no subgrupo leva a categoria superior junto
        const cats = [...new Map(fatos.filter((f) => f.linha === s.codigo).map((f) => [f.categoriaId, f])).values()].sort((a, b) => a.categoria.localeCompare(b.categoria, 'pt-BR'));
        const repetido = (x: FatoDre) => cats.filter((y) => y.categoria === x.categoria).length > 1;
        for (const cat of cats)
          linhas.push({
            rotulo: `      ${repetido(cat) ? `${cat.categoria} (${cat.categoriaSuperior})` : cat.categoria}`,
            tipo: 'folha',
            valores: celulas(s.codigo, (f) => f.categoriaId === cat.categoriaId),
          });
      }
    }
  }

  autoTable(doc, {
    ...estiloTabela,
    startY: y,
    head: [cab],
    body: linhas.map((l) => [l.rotulo, ...l.valores]),
    columnStyles: { 0: { cellWidth: 'auto', minCellWidth: 150 } },
    didParseCell: (h: CellHookData) => {
      // Colunas de valor alinhadas à direita (cabeçalho também)
      if (h.section === 'head' && h.column.index > 0) h.cell.styles.halign = 'right';
      if (h.section !== 'body') return;
      const l = linhas[h.row.index];
      if (h.column.index > 0) h.cell.styles.halign = 'right';
      if (l.tipo === 'total') {
        h.cell.styles.fontStyle = 'bold';
        h.cell.styles.fillColor = '#e9ecef';
      } else if (l.tipo === 'grupo') h.cell.styles.fontStyle = 'bold';
      else if (l.tipo === 'folha') h.cell.styles.textColor = '#555555';
    },
  });
}

/* ---------------- Comissões ---------------- */

const num = (n: number) => n.toLocaleString('pt-BR');
const mesBr = (mes: string) => `${mes.slice(5, 7)}/${mes.slice(0, 4)}`;

/** Igual à impressão A4 de Comissões da tela (front: pages/servicos/impressaoComissoes.ts) */
async function pdfComissoes(doc: jsPDF, trx: Trx, c: Contexto) {
  const L = doc.internal.pageSize.getWidth();
  let y = cabecalho(doc, 'Comissões por usuário', c, [
    ['Período (conclusão da OS)', `${dataBr(c.de)} a ${dataBr(c.ate)}`],
    ['Responsável', 'Todos'],
    ['Impresso em', agoraBr()],
  ]);
  const dados = await relatorioComissoes(trx, { de: c.de, ate: c.ate });
  // A OS grava o nome do produto na descrição do item ao salvar
  const nomeItem = (descricao: string) => descricao || 'Produto';
  const total = (u: (typeof dados)[number]) => u.comissaoServicos + u.comissaoProdutos;
  y = quadroTotal(doc, y, 'Total de comissões no período', `R$ ${brl(dados.reduce((t, u) => t + total(u), 0))}`);
  if (!dados.length) {
    doc.setFont('helvetica', 'normal');
    doc.setFontSize(9);
    doc.text('Nenhuma comissão no período.', M, y + 22);
    return;
  }
  y += 8;
  for (const u of dados) {
    y = tituloSecao(doc, y + 10, u.nome, `R$ ${brl(total(u))}`);
    // Resumo: base e comissão de serviços e de produtos (rótulo cinza em cima)
    const col = (L - 2 * M) / 4;
    (
      [
        ['Serviços (base)', u.baseServicos],
        ['Comissão de serviços', u.comissaoServicos],
        ['Produtos (base)', u.baseProdutos],
        ['Comissão de produtos', u.comissaoProdutos],
      ] as const
    ).forEach(([rotulo, v], i) => {
      doc.setFont('helvetica', 'normal');
      doc.setFontSize(8);
      doc.setTextColor(CINZA);
      doc.text(rotulo, M + 4 + i * col, y + 8);
      doc.setFontSize(9);
      doc.setTextColor(TEXTO);
      doc.text(`R$ ${brl(v)}`, M + 4 + i * col, y + 19);
    });
    y += 28;
    // Metas do mês
    for (const m of u.metas) {
      doc.setFontSize(8.5);
      doc.setTextColor('#333333');
      const texto = `• ${m.atingida ? 'Meta atingida' : 'Meta não atingida'}: ${m.tipo === 'servico' ? 'Serviços' : 'Produtos'} em ${mesBr(m.mes)} — R$ ${brl(m.total)} de R$ ${brl(m.meta)}${m.atingida ? ` (comissão de ${num(m.percentual)}% em todos os itens do mês)` : ''}`;
      const linhas = doc.splitTextToSize(texto, L - 2 * M - 10) as string[];
      doc.text(linhas, M + 6, y + 6);
      y += linhas.length * 11;
    }
    autoTable(doc, {
      ...estiloTabela,
      startY: y + 2,
      head: [['OS', 'Conclusão', 'Cliente', 'Tipo', 'Item', 'Qtd.', 'Base (R$)', '%', 'Comissão (R$)']],
      body: [
        ...u.itens.map((i) => [`nº ${i.osNumero}`, dataBr(i.data), i.cliente, i.tipo === 'servico' ? 'Serviço' : 'Produto', nomeItem(i.descricao), num(i.quantidade), brl(i.base), `${num(i.percentual)}${i.metaAtingida ? ' (meta)' : ''}`, brl(i.comissao)]),
        [{ content: `Total de ${u.nome}`, colSpan: 8 }, brl(total(u))],
      ],
      columnStyles: { 5: { halign: 'right' }, 6: { halign: 'right' }, 7: { halign: 'right' }, 8: { halign: 'right' } },
      didParseCell: (h: CellHookData) => {
        if (h.section === 'head' && h.column.index >= 5) h.cell.styles.halign = 'right';
        // Linha do total do usuário: negrito com linha em cima
        if (h.section === 'body' && h.row.index === u.itens.length) {
          h.cell.styles.fontStyle = 'bold';
          h.cell.styles.lineWidth = { top: 0.8, bottom: 0.6 };
          h.cell.styles.lineColor = TEXTO;
        }
      },
    });
    y = (doc as unknown as { lastAutoTable: { finalY: number } }).lastAutoTable.finalY + 6;
  }
}

/* ---------------- Análise financeira (tabela genérica) ---------------- */

const MESES_LONGOS = ['Janeiro', 'Fevereiro', 'Março', 'Abril', 'Maio', 'Junho', 'Julho', 'Agosto', 'Setembro', 'Outubro', 'Novembro', 'Dezembro'];
const mesLongo = (m: string) => `${MESES_LONGOS[Number(m.slice(5, 7)) - 1]}/${m.slice(0, 4)}`;

/** Valor da célula no formato da tela (moeda, data, mês, inteiro, %) */
function celula(col: Coluna, v: Linha[string]) {
  if (v === null || v === undefined || v === '') return '';
  if (col.tipo === 'moeda') return brl(Number(v));
  if (col.tipo === 'percentual') return `${brl(Number(v))}%`;
  if (col.tipo === 'inteiro') return num(Number(v));
  if (col.tipo === 'quantidade') return Number(v).toLocaleString('pt-BR', { maximumFractionDigits: 3 });
  if (col.tipo === 'data') return dataBr(String(v));
  if (col.tipo === 'mes') return mesLongo(String(v));
  return String(v);
}

/** Valor do destaque como na tela (R$, quantidade, % ou número com o sufixo) */
function valorDestaque(d: Destaque) {
  if (d.tipo === 'moeda') return `R$ ${brl(d.valor)}`;
  if (d.tipo === 'percentual') return `${brl(d.valor)}%`;
  if (d.tipo === 'quantidade') return `${d.valor.toLocaleString('pt-BR', { maximumFractionDigits: 3 })}${d.sufixo ?? ''}`;
  return `${num(d.valor)}${d.sufixo ?? ''}`;
}

/**
 * Tabela no padrão da tela: agrupada pelo agrupamento padrão do relatório (linha do grupo, linhas e subtotal) e o
 * total no fim; os destaques vão em cima, como na tela.
 */
function pdfTabela(doc: jsPDF, r: Relatorio, c: Contexto) {
  const L = doc.internal.pageSize.getWidth();
  let y = cabecalho(doc, r.titulo, c, [...r.info, ['Envio automático', 'Agendador de relatórios'], ['Impresso em', agoraBr()]]);
  // Destaques em até 4 colunas (rótulo cinza em cima, valor em negrito e, se houver, o detalhe embaixo)
  if (r.destaques.length) {
    const col = (L - 2 * M) / Math.min(4, r.destaques.length);
    const altura = r.destaques.some((d) => d.detalhe) ? 38 : 28;
    r.destaques.forEach((d, i) => {
      const cx = M + (i % 4) * col;
      const cy = y + 4 + Math.floor(i / 4) * altura;
      doc.setFont('helvetica', 'normal');
      doc.setFontSize(8);
      doc.setTextColor(CINZA);
      doc.text(d.rotulo, cx, cy + 8);
      doc.setFont('helvetica', 'bold');
      doc.setFontSize(10.5);
      doc.setTextColor(TEXTO);
      doc.text(valorDestaque(d), cx, cy + 21);
      if (d.detalhe) {
        doc.setFont('helvetica', 'normal');
        doc.setFontSize(7.5);
        doc.setTextColor(CINZA);
        doc.text(d.detalhe, cx, cy + 31, { maxWidth: col - 8 });
      }
    });
    y += Math.ceil(r.destaques.length / 4) * altura + 10;
  }
  if (!r.linhas.length) {
    doc.setFont('helvetica', 'normal');
    doc.setFontSize(9);
    doc.setTextColor(TEXTO);
    doc.text(r.vazio, M, y + 16);
    return;
  }
  const agrup = r.agrupamentos[0];
  // Agrupada por uma coluna, ela sai das linhas (o valor já está na linha do grupo), e as que o grupo já diz
  const colAgrup = agrup?.chave ? r.colunas.find((col) => col.chave === agrup.chave) : undefined;
  const colunas = colunasVisiveis(r.colunas, agrup);
  const somar = (linhas: Linha[]) => colunas.map((col) => (col.soma ? linhas.reduce((s, l) => s + (Number(l[col.chave]) || 0), 0) : null));
  const linhaTotal = (rotulo: string, linhas: Linha[]) => {
    const somas = somar(linhas);
    const primeira = somas.findIndex((v) => v !== null);
    if (primeira < 0) return null;
    // O rótulo ocupa as colunas antes da primeira soma
    return [{ content: rotulo, colSpan: Math.max(1, primeira) }, ...colunas.slice(Math.max(1, primeira)).map((col, i) => (somas[i + Math.max(1, primeira)] === null ? '' : celula(col, Math.round(somas[i + Math.max(1, primeira)]! * 100) / 100)))];
  };
  type Corpo = (string | { content: string; colSpan: number })[];
  const corpo: Corpo[] = [];
  const estilo: ('grupo' | 'subtotal' | 'total' | 'linha')[] = [];
  const grupos = new Map<string, Linha[]>();
  if (agrup?.chave) {
    for (const l of r.linhas) {
      const k = agrup.mes ? String(l[agrup.chave] ?? '').slice(0, 7) : String(l[agrup.chave] ?? '');
      grupos.set(k, [...(grupos.get(k) ?? []), l]);
    }
  } else grupos.set('', r.linhas);
  const chaves = [...grupos.keys()].sort((a, b) => (agrup?.mes ? a.localeCompare(b) : a.localeCompare(b, 'pt-BR', { numeric: true })));
  for (const k of chaves) {
    const linhas = grupos.get(k)!;
    // Como na tela: a data do grupo em dd/mm/aaaa, o mês por extenso
    const rotulo = agrup?.mes ? mesLongo(k) : (colAgrup && k ? celula(colAgrup, k) : k) || '(em branco)';
    if (agrup?.chave) {
      corpo.push([{ content: `${agrup.titulo}: ${rotulo}`, colSpan: colunas.length }]);
      estilo.push('grupo');
    }
    for (const l of linhas) {
      corpo.push(colunas.map((col) => celula(col, l[col.chave])));
      estilo.push('linha');
    }
    // O nome do grupo já está na linha do grupo: o subtotal não repete
    const sub = agrup?.chave ? linhaTotal('Subtotal', linhas) : null;
    if (sub) {
      corpo.push(sub);
      estilo.push('subtotal');
    }
  }
  const total = linhaTotal('Total', r.linhas);
  if (total) {
    corpo.push(total);
    estilo.push('total');
  }
  const direita = (col: Coluna) => col.tipo === 'moeda' || col.tipo === 'inteiro' || col.tipo === 'quantidade' || col.tipo === 'percentual';
  autoTable(doc, {
    ...estiloTabela,
    startY: y,
    head: [colunas.map((col) => col.titulo)],
    body: corpo,
    columnStyles: Object.fromEntries(colunas.map((col, i) => [i, direita(col) ? { halign: 'right' as const } : {}])),
    didParseCell: (h: CellHookData) => {
      if (h.section === 'head' && colunas[h.column.index] && direita(colunas[h.column.index])) h.cell.styles.halign = 'right';
      if (h.section !== 'body') return;
      const e = estilo[h.row.index];
      // Número abaixo de zero em vermelho (como na tela e na impressão)
      const col = colunas[h.column.index];
      if (e !== 'grupo' && col && direita(col) && /^-/.test(String(h.cell.raw ?? ''))) h.cell.styles.textColor = NEGATIVO;
      // Agrupada: as linhas e o subtotal recuados sob a linha do grupo
      if (agrup?.chave && (e === 'linha' || e === 'subtotal') && h.column.index === 0) h.cell.styles.cellPadding = { top: 3, right: 4, bottom: 3, left: 14 };
      if (e === 'grupo') {
        h.cell.styles.fontStyle = 'bold';
        h.cell.styles.fillColor = '#eeeeee';
        h.cell.styles.halign = 'left';
      } else if (e === 'subtotal' || e === 'total') {
        h.cell.styles.fontStyle = 'bold';
        h.cell.styles.lineWidth = { top: 0.8, bottom: 0.6 };
        h.cell.styles.lineColor = TEXTO;
      }
    },
  });
}

/** Gera o PDF do relatório no intervalo (de/ate) */
export async function gerarRelatorioPdf(trx: Trx, chave: string, c: Contexto): Promise<Buffer> {
  const rel = relatorioAgendavel(chave);
  if (!rel) throw new Error(`Relatório desconhecido: ${chave}`);
  // Relatórios da base (Análise financeira, Vendas, Compras e Estoque): a mesma função da tela, em tabela
  const gerar = RELATORIOS_FINANCEIROS.some((r) => r.chave === chave)
    ? gerarRelatorioFinanceiro
    : RELATORIOS_VENDAS.some((r) => r.chave === chave)
      ? gerarRelatorioVendas
      : RELATORIOS_COMPRAS.some((r) => r.chave === chave)
        ? gerarRelatorioCompras
        : RELATORIOS_ESTOQUE.some((r) => r.chave === chave)
          ? gerarRelatorioEstoque
          : null;
  if (gerar) {
    const r = await gerar(trx, chave, { de: c.de, ate: c.ate }, hojeBrasilia());
    // Muitas colunas: paisagem
    // As colunas que o agrupamento padrão tira das linhas não contam (pdfTabela)
    const doc = novoDoc(colunasVisiveis(r.colunas, r.agrupamentos[0]).length > 7);
    pdfTabela(doc, r, c);
    rodape(doc, c);
    return Buffer.from(doc.output('arraybuffer'));
  }
  // DRE (competência) e visão de caixa (o mesmo DRE pela data do pagamento)
  const caixa = chave.startsWith('caixa-');
  const modo = chave.startsWith('dre-') ? (chave.slice(4) as ModoDre) : caixa ? (chave.slice(6) as ModoDre) : null;
  // DRE com muitas colunas (análise ou vários meses/centros) sai em paisagem
  const doc = novoDoc(!!modo);
  if (modo) {
    // Análise horizontal: carrega também o mês anterior ao período (base de comparação do 1º mês)
    const de = modo === 'analise' ? `${mesAnterior(c.de.slice(0, 7))}-01` : c.de;
    pdfDre(doc, modo, rel.nome, await (caixa ? fatosDreCaixa(trx, de, c.ate) : fatosDre(trx, de, c.ate)), c, caixa ? 'Período (data do pagamento)' : 'Período (competência)');
  } else await pdfComissoes(doc, trx, c);
  rodape(doc, c);
  return Buffer.from(doc.output('arraybuffer'));
}
