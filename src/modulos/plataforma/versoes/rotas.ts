import express, { Router } from 'express';
import { exigirMaster } from '../../../core/auth/middleware.js';
import { requisicaoInvalida } from '../../../core/erros.js';
import { naPlataforma, validar, zUuid } from '../../../core/http.js';
import { enviarObjeto, exigirR2, testarConexao } from '../../../core/r2.js';
import {
  alterarProjeto,
  consultarPublicado,
  criarProjeto,
  excluirProjeto,
  listarProjetos,
  obterProjeto,
  pastaDoProjeto,
  publicarVersao,
  statusR2,
  tornarAtual,
  zAlterarProjeto,
  zNomeArquivo,
  zNovoProjeto,
  zPublicacao,
} from './servico.js';

/** /api/plataforma/versoes — versões dos apps Electron no Cloudflare R2 (só master) */
export const versoesRotas = Router();
versoesRotas.use(exigirMaster);

/* ---------- Conexão com o R2 (chaves no .env da API) ---------- */

versoesRotas.get('/r2', (_req, res) => {
  res.json(statusR2());
});

versoesRotas.post('/r2/testar', async (_req, res) => {
  await testarConexao();
  res.json({ ok: true });
});

/* ---------- Projetos ---------- */

versoesRotas.get('/projetos', async (req, res) => {
  res.json(await naPlataforma(req, listarProjetos));
});

// 201 { projeto, importada: '1.0.3' | null } — importada = versão que já estava publicada na pasta
versoesRotas.post('/projetos', async (req, res) => {
  const dados = validar(zNovoProjeto, req.body);
  res.status(201).json(await naPlataforma(req, (trx) => criarProjeto(trx, req.usuario!.id, dados)));
});

versoesRotas.get('/projetos/:id', async (req, res) => {
  const id = validar(zUuid, req.params.id);
  res.json(await naPlataforma(req, (trx) => obterProjeto(trx, id)));
});

versoesRotas.put('/projetos/:id', async (req, res) => {
  const id = validar(zUuid, req.params.id);
  const dados = validar(zAlterarProjeto, req.body);
  res.json(await naPlataforma(req, (trx) => alterarProjeto(trx, id, dados)));
});

versoesRotas.delete('/projetos/:id', async (req, res) => {
  const id = validar(zUuid, req.params.id);
  await naPlataforma(req, (trx) => excluirProjeto(trx, id));
  res.sendStatus(204);
});

/** { versao: '1.0.3' | null } lido do latest.yml público */
versoesRotas.get('/projetos/:id/publicado', async (req, res) => {
  const id = validar(zUuid, req.params.id);
  const pasta = await naPlataforma(req, (trx) => pastaDoProjeto(trx, id));
  res.json(await consultarPublicado(pasta));
});

/*
 * Envio de um arquivo da versão (instalador, .blockmap…): corpo bruto, nome em ?nome=.
 * O arquivo é repassado ao R2 e não fica na API.
 */
versoesRotas.put('/projetos/:id/arquivos', express.raw({ type: () => true, limit: '2gb' }), async (req, res) => {
  const id = validar(zUuid, req.params.id);
  const nome = validar(zNomeArquivo, req.query.nome);
  if (!Buffer.isBuffer(req.body) || !req.body.length) throw requisicaoInvalida('Arquivo vazio');
  exigirR2();
  const pasta = await naPlataforma(req, (trx) => pastaDoProjeto(trx, id));
  await enviarObjeto(`${pasta}/${nome}`, req.body);
  res.json({ ok: true });
});

/** Publica a versão (o latest.yml vai por último); devolve o projeto atualizado */
versoesRotas.post('/projetos/:id/versoes', async (req, res) => {
  const id = validar(zUuid, req.params.id);
  const dados = validar(zPublicacao, req.body);
  exigirR2();
  res.status(201).json(await naPlataforma(req, (trx) => publicarVersao(trx, id, req.usuario!.id, dados)));
});

versoesRotas.post('/projetos/:id/versoes/:versaoId/atual', async (req, res) => {
  const id = validar(zUuid, req.params.id);
  const versaoId = validar(zUuid, req.params.versaoId);
  exigirR2();
  res.json(await naPlataforma(req, (trx) => tornarAtual(trx, id, versaoId)));
});
