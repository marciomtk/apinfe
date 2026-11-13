import { Router } from 'express';
import { exigirMaster } from '../../../core/auth/middleware.js';
import { naPlataforma, validar } from '../../../core/http.js';
import { ErroApi } from '../../../core/erros.js';
import { lerCaptcha, listarModelos, testarIa } from '../../../core/ia.js';
import { capturarCaptchaSefazBa } from '../../../core/captchaSefazBa.js';
import { configIa, excluirIa, salvarIa, statusIa, zIa } from './servico.js';

/** /api/plataforma/ia — chave e modelo da IA de leitura de documentos (só master; a chave nunca volta) */
export const iaPlataformaRotas = Router();
iaPlataformaRotas.use(exigirMaster);

iaPlataformaRotas.get('/', async (req, res) => {
  res.json(await naPlataforma(req, statusIa));
});

iaPlataformaRotas.put('/', async (req, res) => {
  const dados = validar(zIa, req.body);
  res.json(await naPlataforma(req, (trx) => salvarIa(trx, req.usuario!.id, dados)));
});

iaPlataformaRotas.delete('/', async (req, res) => {
  await naPlataforma(req, (trx) => excluirIa(trx, req.usuario!.id));
  res.sendStatus(204);
});

// GET /api/plataforma/ia/modelos → modelos que a chave salva pode usar ([] sem configuração)
iaPlataformaRotas.get('/modelos', async (req, res) => {
  const c = await naPlataforma(req, configIa);
  res.json(c ? await listarModelos(c.chave) : []);
});

// POST /api/plataforma/ia/testar → { modelo } (testa a configuração salva)
iaPlataformaRotas.post('/testar', async (req, res) => {
  const c = await naPlataforma(req, configIa);
  if (!c) throw new ErroApi(409, 'A IA ainda não foi configurada', 'ia_nao_configurada');
  res.json(await testarIa(c));
});

// POST /api/plataforma/ia/captcha-sefaz-ba → { texto, imagem } (Tarefas: baixa o captcha da consulta de NFC-e da SEFAZ-BA e lê com a IA)
iaPlataformaRotas.post('/captcha-sefaz-ba', async (req, res) => {
  const c = await naPlataforma(req, configIa);
  if (!c) throw new ErroApi(409, 'A IA ainda não foi configurada (Ferramentas → Inteligência artificial)', 'ia_nao_configurada');
  const img = await capturarCaptchaSefazBa();
  const texto = await lerCaptcha(c, img);
  res.json({ texto, imagem: `data:${img.tipoMime};base64,${img.conteudo.toString('base64')}`, modelo: c.modelo });
});
