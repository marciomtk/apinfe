// Rotas de emissão de NF-e / NFC-e (legado: um emitente só, configurado no .env, protegidas por x-api-key).
// TODO: tornar multi-tenant (certificado/emitente por tenant e numeração via proximo_numero).
import express, { Router, type NextFunction, type Request, type Response } from 'express';
import path from 'node:path';
import { Emissor, ErroAguarde, ErroSefaz, ErroValidacao } from './emissor.js';

export async function criarRotasFiscais(): Promise<Router> {
  const API_KEY = process.env.API_KEY;
  if (!API_KEY) throw new Error('Defina API_KEY no .env — a API emite documentos fiscais e não pode ficar aberta');

  const emissor = await Emissor.criar();
  const rotas = Router();
  rotas.use(express.json({ limit: '1mb' }));

  rotas.use((req, res, next) => {
    if (req.header('x-api-key') !== API_KEY) return res.status(401).json({ erro: 'x-api-key inválida' });
    next();
  });

  rotas.get('/status', async (_req, res) => {
    res.json(await emissor.status());
  });

  // Corpo: { serie, numero?, itens[], pagamentos[], destinatario?, naturezaOperacao?, informacoesComplementares? }
  rotas.post('/nfce', async (req, res) => {
    res.status(201).json(await emissor.emitir({ ...req.body, modelo: 65 }));
  });

  rotas.post('/nfe', async (req, res) => {
    res.status(201).json(await emissor.emitir({ ...req.body, modelo: 55 }));
  });

  rotas.get('/notas/:chave/xml', (req, res) => {
    res.type('application/xml').send(emissor.xml(req.params.chave));
  });

  rotas.get('/notas/:chave/danfe', async (req, res) => {
    res.sendFile(path.resolve(await emissor.danfe(req.params.chave)));
  });

  rotas.post('/notas/:chave/cancelar', async (req, res) => {
    res.json(await emissor.cancelar(req.params.chave, String(req.body?.justificativa ?? '')));
  });

  // Corpo: { modelo: 55|65, serie, numeroInicial, numeroFinal?, justificativa }
  rotas.post('/inutilizar', async (req, res) => {
    const { modelo, serie, numeroInicial, numeroFinal, justificativa } = req.body ?? {};
    res.json(
      await emissor.inutilizar({
        modelo: Number(modelo) as 55 | 65,
        serie: Number(serie),
        numeroInicial: Number(numeroInicial),
        numeroFinal: numeroFinal === undefined ? undefined : Number(numeroFinal),
        justificativa: String(justificativa ?? ''),
      }),
    );
  });

  // --- Notas recebidas (emitidas por terceiros contra o nosso CNPJ) ---

  // Corpo opcional: { ciencia?: boolean } — padrão true: manifesta ciência nos resumos novos
  // para a SEFAZ liberar o XML completo na próxima sincronização
  rotas.post('/dfe/sincronizar', async (req, res) => {
    res.json(await emissor.recebidas.sincronizar({ ciencia: req.body?.ciencia !== false }));
  });

  // Corpo: { chave } — 200 com XML completo disponível; 202 se a SEFAZ ainda não liberou (chame de novo depois)
  rotas.post('/dfe/baixar', async (req, res) => {
    const nota = await emissor.recebidas.baixar(String(req.body?.chave ?? '').replace(/\D/g, ''));
    res.status(nota.situacao === 'completa' ? 200 : 202).json(nota);
  });

  rotas.get('/dfe/recebidas', (_req, res) => {
    res.json(emissor.recebidas.listar());
  });

  rotas.get('/dfe/recebidas/:chave/xml', (req, res) => {
    res.type('application/xml').send(emissor.recebidas.xml(req.params.chave));
  });

  rotas.use((err: Error, _req: Request, res: Response, _next: NextFunction) => {
    if (err instanceof ErroValidacao) return res.status(400).json({ erro: err.message });
    if (err instanceof ErroAguarde) return res.status(429).json({ erro: err.message, proximaConsulta: err.proximaConsulta });
    if (err instanceof ErroSefaz) return res.status(422).json({ erro: err.message, cStat: err.cStat });
    // Erros da lib (rejeições lançadas como exceção, timeout da SEFAZ...)
    console.error(err);
    res.status(502).json({ erro: err.message });
  });

  console.log(`Módulo fiscal: ${emissor.env.ambiente === 1 ? 'PRODUÇÃO' : 'homologação'}, ${emissor.env.uf}`);
  return rotas;
}
