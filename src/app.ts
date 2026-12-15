import express, { Router } from 'express';
import { env } from './config/env.js';
import { autenticar } from './core/auth/middleware.js';
import { cors, tratarErros } from './core/http.js';
import { naoEncontrado } from './core/erros.js';
import { authPlataformaRotas } from './modulos/plataforma/auth/rotas.js';
import { usuariosPlataformaRotas } from './modulos/plataforma/usuarios/rotas.js';
import { catalogoRotas } from './modulos/plataforma/catalogo/rotas.js';
import { tenantsRotas } from './modulos/plataforma/tenants/rotas.js';
import { logsRotas } from './modulos/plataforma/logs/rotas.js';
import { versoesRotas } from './modulos/plataforma/versoes/rotas.js';
import { cobrancasRotas, coraRotas } from './modulos/plataforma/cora/rotas.js';
import { webhookCoraRotas } from './modulos/plataforma/cora/webhook.js';
import { authErpRotas } from './modulos/erp/auth/rotas.js';
import { pessoasRotas } from './modulos/erp/pessoas/rotas.js';
import { veiculosRotas } from './modulos/erp/pessoas/veiculos.js';
import { minhaContaRotas } from './modulos/erp/minhaConta/rotas.js';
import { planoRotas } from './modulos/erp/plano/rotas.js';
import { cnaesRotas, empresaRotas } from './modulos/erp/empresa/rotas.js';
import { consultasRotas } from './modulos/consultas.js';
import { municipiosRotas } from './modulos/municipios.js';
import { certificadoRotas } from './modulos/erp/certificado/rotas.js';
import { configuracaoNotasRotas } from './modulos/erp/configuracaoNotas/rotas.js';
import { configuracaoPdvRotas } from './modulos/erp/configuracaoPdv/rotas.js';
import { integracoesRotas } from './modulos/erp/integracoes/rotas.js';
import { perifericosRotas } from './modulos/erp/perifericos/rotas.js';
import { pdvsInstaladosRotas } from './modulos/erp/pdvsInstalados/rotas.js';
import { pixRotas } from './modulos/erp/pix/rotas.js';
import { notasRecebidasRotas } from './modulos/erp/notasRecebidas/rotas.js';
import { nfseRotas } from './modulos/erp/nfse/rotas.js';
import { nfceRotas } from './modulos/erp/nfce/rotas.js';
import { usuariosRotas } from './modulos/erp/usuarios/rotas.js';
import { tabelasFiscaisErpRotas } from './modulos/erp/tabelasFiscais/rotas.js';
import { gruposTributariosRotas } from './modulos/erp/gruposTributarios/rotas.js';
import { estoqueRotas, produtosRotas } from './modulos/erp/estoque/rotas.js';
import { arquivosRotas } from './modulos/erp/arquivos.js';
import { imagensRotas } from './modulos/erp/imagens.js';
import { agenteIaRotas } from './modulos/erp/agenteIa.js';
import { logsErpRotas } from './modulos/erp/logs.js';
import { importacoesRotas } from './modulos/erp/importacoes.js';
import { iaPlataformaRotas } from './modulos/plataforma/ia/rotas.js';
import { categoriasRotas, centrosRotas, contasFinanceirasRotas, contasPadraoRotas, financeiroRotas, formasPagamentoRotas, lancamentosRotas } from './modulos/erp/financeiro/rotas.js';
import { caixaRotas } from './modulos/erp/caixa/rotas.js';
import { ordensServicoRotas } from './modulos/erp/ordensServico/rotas.js';
import { orcamentosServicoRotas } from './modulos/erp/orcamentosServico/rotas.js';
import { servicosRotas } from './modulos/erp/servicos/rotas.js';
import { favoritosRotas } from './modulos/erp/favoritos/rotas.js';
import { comprasRotas } from './modulos/erp/compras/rotas.js';
import { relatoriosRotas } from './modulos/erp/relatorios/rotas.js';
import { dashboardRotas } from './modulos/erp/dashboard/rotas.js';
import { notificacoesRotas } from './modulos/erp/notificacoes.js';
import { tabelasFiscaisRotas } from './modulos/plataforma/tabelasFiscais/rotas.js';
import { beijaflorRotas } from './modulos/plataforma/beijaflor/rotas.js';

/**
 * Monta a API. Novos módulos:
 *  - da plataforma (área /adm): registre em `plataforma` (já exige token de plataforma);
 *  - do ERP: registre em `erp` (já exige token de tenant; use noTenant() nas rotas).
 */
export function criarApp(opcoes: { rotasFiscais?: Router } = {}) {
  const app = express();
  app.disable('x-powered-by');
  app.set('trust proxy', 1);
  app.use(cors(env.CORS_ORIGENS.split(',').map((o) => o.trim())));
  // Requisição lenta (mais de 400 ms) aparece no console, com o tempo: ajuda a achar o que segura as telas
  app.use((req, res, next) => {
    const inicio = performance.now();
    res.on('finish', () => {
      const ms = Math.round(performance.now() - inicio);
      if (ms > 400) console.warn(`lenta: ${req.method} ${req.originalUrl.split('?')[0]} ${ms} ms`);
    });
    next();
  });

  const api = Router();
  api.use(express.json({ limit: '1mb' }));
  api.get('/saude', (_req, res) => res.json({ ok: true }));

  // ---------- Plataforma (/api/plataforma) ----------
  api.use('/plataforma/auth', authPlataformaRotas);
  const plataforma = Router();
  plataforma.use(autenticar('plataforma'));
  plataforma.use('/usuarios', usuariosPlataformaRotas);
  // Antes de tenantsRotas: /tenants/disponivel e /tenants/:id/cobrancas
  plataforma.use('/tenants', cobrancasRotas);
  plataforma.use('/tenants', tenantsRotas);
  plataforma.use('/cora', coraRotas);
  plataforma.use('/ia', iaPlataformaRotas);
  plataforma.use('/consultas', consultasRotas);
  plataforma.use('/municipios', municipiosRotas);
  plataforma.use('/logs', logsRotas);
  plataforma.use('/versoes', versoesRotas);
  plataforma.use('/tabelas-fiscais', tabelasFiscaisRotas);
  plataforma.use('/beijaflor', beijaflorRotas);
  plataforma.use('/', catalogoRotas);
  plataforma.use(() => {
    throw naoEncontrado('Rota não encontrada');
  });
  api.use('/plataforma', plataforma);

  // ---------- Webhooks (sem login; cada um valida a origem) ----------
  api.use('/webhooks/cora', webhookCoraRotas);

  // ---------- ERP (/api) ----------
  api.use('/auth', authErpRotas);
  const erp = Router();
  erp.use(autenticar('tenant'));
  // Frota do cliente (antes de /pessoas: /pessoas/:id/veiculos)
  erp.use('/pessoas/:pessoaId/veiculos', veiculosRotas);
  erp.use('/pessoas', pessoasRotas);
  erp.use('/minha-conta', minhaContaRotas);
  erp.use('/plano', planoRotas);
  erp.use('/empresa', empresaRotas);
  erp.use('/cnaes', cnaesRotas);
  erp.use('/consultas', consultasRotas);
  erp.use('/municipios', municipiosRotas);
  erp.use('/certificado', certificadoRotas);
  erp.use('/configuracao-notas', configuracaoNotasRotas);
  erp.use('/configuracao-pdv', configuracaoPdvRotas);
  erp.use('/pdvs-instalados', pdvsInstaladosRotas);
  erp.use('/integracoes', integracoesRotas);
  erp.use('/perifericos', perifericosRotas);
  erp.use('/pix', pixRotas);
  erp.use('/notas-recebidas', notasRecebidasRotas);
  erp.use('/nfse', nfseRotas);
  erp.use('/nfce', nfceRotas);
  erp.use('/usuarios', usuariosRotas);
  erp.use('/tabelas-fiscais', tabelasFiscaisErpRotas);
  erp.use('/grupos-tributarios', gruposTributariosRotas);
  erp.use('/estoque', estoqueRotas);
  erp.use('/produtos', produtosRotas);
  erp.use('/contas-financeiras', contasFinanceirasRotas);
  erp.use('/formas-pagamento', formasPagamentoRotas);
  erp.use('/contas-padrao', contasPadraoRotas);
  erp.use('/categorias-financeiras', categoriasRotas);
  erp.use('/centros-custo', centrosRotas);
  erp.use('/lancamentos', lancamentosRotas);
  erp.use('/caixa', caixaRotas);
  erp.use('/ordens-servico', ordensServicoRotas);
  erp.use('/orcamentos-servico', orcamentosServicoRotas);
  erp.use('/servicos', servicosRotas);
  erp.use('/favoritos', favoritosRotas);
  erp.use('/compras', comprasRotas);
  erp.use('/relatorios', relatoriosRotas);
  erp.use('/dashboard', dashboardRotas);
  erp.use('/notificacoes', notificacoesRotas);
  erp.use('/financeiro', financeiroRotas);
  erp.use('/arquivos', arquivosRotas);
  erp.use('/imagens', imagensRotas);
  erp.use('/agente-ia', agenteIaRotas);
  erp.use('/logs', logsErpRotas);
  erp.use('/importacoes', importacoesRotas);
  api.use('/', erp);

  api.use(() => {
    throw naoEncontrado('Rota não encontrada');
  });
  api.use(tratarErros);
  app.use('/api', api);

  // Emissão fiscal (legado, x-api-key) na raiz, como antes
  if (opcoes.rotasFiscais) app.use(opcoes.rotasFiscais);

  return app;
}
