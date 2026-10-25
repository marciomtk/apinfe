import { Router } from 'express';
import { exigirMaster } from '../../../core/auth/middleware.js';
import { naPlataforma } from '../../../core/http.js';
import { requisicaoInvalida } from '../../../core/erros.js';
import { ehTabelaSped, sincronizarCclasstrib, sincronizarCest, sincronizarIbpt, sincronizarMunicipios, sincronizarSped, situacao, TODAS_TABELAS_SPED } from './servico.js';

/** /api/plataforma/tabelas-fiscais — sincronização do IBPT (por UF), da cClassTrib e das tabelas do SPED (só master) */
export const tabelasFiscaisRotas = Router();
tabelasFiscaisRotas.use(exigirMaster);

tabelasFiscaisRotas.get('/', async (req, res) => {
  res.json(await naPlataforma(req, situacao));
});

tabelasFiscaisRotas.post('/ibpt/:uf/sincronizar', async (req, res) => {
  res.json(await sincronizarIbpt((fn) => naPlataforma(req, fn), req.usuario!.id, String(req.params.uf)));
});

tabelasFiscaisRotas.post('/cclasstrib/sincronizar', async (req, res) => {
  res.json(await sincronizarCclasstrib((fn) => naPlataforma(req, fn), req.usuario!.id));
});

/** Todas as tabelas do SPED, baixando só as que mudaram de versão */
tabelasFiscaisRotas.post('/sped/sincronizar', async (req, res) => {
  res.json(await sincronizarSped((fn) => naPlataforma(req, fn), req.usuario!.id, TODAS_TABELAS_SPED, false));
});

/** Uma tabela do SPED, sempre baixando de novo */
tabelasFiscaisRotas.post('/sped/:tabela/sincronizar', async (req, res) => {
  const tabela = String(req.params.tabela);
  if (!ehTabelaSped(tabela)) throw requisicaoInvalida('Tabela do SPED inválida');
  res.json(await sincronizarSped((fn) => naPlataforma(req, fn), req.usuario!.id, [tabela], true));
});

/** Municípios do IBGE (todas as UFs de uma vez) */
tabelasFiscaisRotas.post('/municipios/sincronizar', async (req, res) => {
  res.json(await sincronizarMunicipios((fn) => naPlataforma(req, fn), req.usuario!.id));
});

/** CEST: Convênio ICMS 142/18 (CONFAZ), conferido com o COD_CEST do SPED Fiscal */
tabelasFiscaisRotas.post('/cest/sincronizar', async (req, res) => {
  res.json(await sincronizarCest((fn) => naPlataforma(req, fn), req.usuario!.id));
});
