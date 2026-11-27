/*
 * Teste do núcleo da NFC-e (sem rede): `npx tsx pacotes/fiscal/testes/nfce.teste.ts` (na raiz da API).
 *  - chave de acesso (DV conferido com o exemplo da NT 2025.001);
 *  - NFC-e online e em contingência, QR Code 2 e 3, Simples e regime normal, desconto, troco, cartão/Pix;
 *  - assinatura conferida com a chave pública (DigestValue do infNFe e SignatureValue do SignedInfo) e a do QR Code 3;
 *  - cliente da SEFAZ contra um servidor simulado (status, autorização, consulta, cancelamento, inutilização);
 *  - todos os XML validados contra os esquemas oficiais (esquemas/nfe) com o validar_xsd.py (Python + lxml).
 */
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash, createVerify } from 'node:crypto';
import { mkdtempSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import forge from 'node-forge';
import { chaveAcesso, clienteSefazNfce, digitoChave, NS_NFE, nfceAssinada, TEXTO_HOMOLOGACAO, trocarQrCode, qrCodeNfce, type EntradaNfce } from '../src/index.js';
import { criptoNode, plataformaNode } from '../src/node/index.js';

const aqui = path.dirname(fileURLToPath(import.meta.url));
const saida = mkdtempSync(path.join(tmpdir(), 'nfce-teste-'));
const gravar = (nome: string, esquema: string, xml: string) => writeFileSync(path.join(saida, `${nome}.${esquema}.xml`), xml, 'utf8');
let passos = 0;
const passo = async (nome: string, fn: () => void | Promise<void>) => {
  await fn();
  passos++;
  console.log(`✓ ${nome}`);
};

/* Certificado de teste (autoassinado, no formato do e-CNPJ: "RAZÃO:CNPJ") */
const chaves = forge.pki.rsa.generateKeyPair(2048);
const certForge = forge.pki.createCertificate();
certForge.publicKey = chaves.publicKey;
certForge.serialNumber = '01';
certForge.validity.notBefore = new Date(Date.now() - 86_400_000);
certForge.validity.notAfter = new Date(Date.now() + 365 * 86_400_000);
const nomeCert = [{ name: 'commonName', value: 'EMPRESA TESTE LTDA:11222333000181' }];
certForge.setSubject(nomeCert);
certForge.setIssuer(nomeCert);
certForge.sign(chaves.privateKey, forge.md.sha256.create());
const pem = { key: forge.pki.privateKeyToPem(chaves.privateKey), cert: forge.pki.certificateToPem(certForge) };

const base: EntradaNfce = {
  ambiente: 2,
  serie: 10,
  numero: 123,
  codigoNumerico: '12345678',
  dhEmi: '2026-11-27T10:15:30-03:00',
  emitente: {
    cnpj: '11.222.333/0001-81',
    ie: '123.456.789',
    razaoSocial: 'EMPRESA TESTE LTDA',
    nomeFantasia: 'Loja “Teste” – Centro',
    crt: 1,
    endereco: { logradouro: 'Rua das Flores', numero: '100', bairro: 'Centro', codigoMunicipio: '2931350', municipio: 'Teixeira de Freitas', uf: 'BA', cep: '45995-000', fone: '(73) 3011-0000' },
  },
  itens: [
    {
      codigo: '1',
      descricao: 'Refrigerante lata 350ml',
      gtin: '7894900011517',
      ncm: '22021000',
      cfop: '5102',
      unidade: 'UN',
      quantidade: 2,
      valorUnitario: 10.5,
      desconto: 1,
      origem: 0,
      icms: { csosn: '102' },
      pis: { cst: '49' },
      cofins: { cst: '49' },
      totalTributos: 3.21,
    },
    {
      codigo: 'CERV-01',
      descricao: 'Cerveja   artesanal\nIPA',
      ncm: '22030000',
      cest: '0302100',
      cfop: '5405',
      unidade: 'KG',
      quantidade: 1.5,
      valorUnitario: 7.333,
      origem: 0,
      icms: { csosn: '500' },
      pis: { cst: '04' },
      cofins: { cst: '04' },
    },
  ],
  pagamentos: [
    { meio: '01', valor: 30 },
    { meio: '03', valor: 5 },
  ],
  informacoesComplementares: 'Obrigado pela preferência!',
  responsavelTecnico: { cnpj: '11222333000181', contato: 'Suporte', email: 'suporte@exemplo.com.br', fone: '73999990000' },
};

/** Confere a assinatura XMLDSig do elemento `tag` (Id) com a chave pública do certificado */
function conferirAssinatura(xml: string, tagAssinada: string) {
  const elem = xml.match(new RegExp(`<${tagAssinada} [^>]*>[\\s\\S]*?</${tagAssinada}>`))![0];
  const canonico = elem.replace(`<${tagAssinada} `, `<${tagAssinada} xmlns="${NS_NFE}" `);
  const digest = createHash('sha1').update(canonico, 'utf8').digest('base64');
  assert.equal(xml.match(/<DigestValue>([^<]+)</)![1], digest, `DigestValue do ${tagAssinada}`);
  const signedInfo = xml.match(/<SignedInfo[\s\S]*?<\/SignedInfo>/)![0];
  const valor = xml.match(/<SignatureValue>([^<]+)</)![1];
  assert.ok(createVerify('RSA-SHA1').update(signedInfo, 'utf8').verify(pem.cert, valor, 'base64'), `SignatureValue do ${tagAssinada}`);
}

await passo('chave de acesso: DV no módulo 11 (exemplo da NT 2025.001) e composição', () => {
  const exemplo = '43150108287693000157651010000000971000001251';
  assert.equal(digitoChave(exemplo.slice(0, 43)), Number(exemplo[43]));
  const ch = chaveAcesso({ uf: 'BA', dhEmi: base.dhEmi, cnpj: base.emitente.cnpj, modelo: 65, serie: 10, numero: 123, tpEmis: 1, codigoNumerico: '12345678' });
  assert.equal(ch.length, 44);
  assert.equal(ch.slice(0, 43), '2926111122233300018165010000000123112345678');
});

const online = nfceAssinada(base, pem, criptoNode);
await passo('NFC-e online (Simples, QR Code 3): totais, troco, homologação, textos e assinatura', () => {
  assert.deepEqual([online.totais.vProd, online.totais.vDesc, online.totais.vNF, online.totais.vTroco, online.totais.vTotTrib], [32, 1, 31, 4, 3.21]);
  assert.equal(online.tpEmis, 1);
  assert.ok(online.xml.includes(`<xProd>${TEXTO_HOMOLOGACAO}</xProd>`), '1º item em homologação');
  assert.ok(online.xml.includes('<xProd>Cerveja artesanal IPA</xProd>'), 'espaços e quebras normalizados');
  assert.ok(online.xml.includes('<xFant>Loja "Teste" - Centro</xFant>'), 'aspas curvas e travessão trocados');
  assert.ok(online.xml.includes('<qCom>1.5</qCom><vUnCom>7.333</vUnCom><vProd>11.00</vProd>'), 'quantidade e unitário sem zeros, total arredondado');
  assert.ok(online.xml.includes('<CEST>0302100</CEST><indEscala>S</indEscala>'));
  assert.ok(online.xml.includes('<tPag>03</tPag><vPag>5.00</vPag><card><tpIntegra>2</tpIntegra></card>'), 'cartão com o grupo card');
  assert.ok(online.xml.includes('<vTroco>4.00</vTroco>'));
  assert.equal(online.qrCode, `http://hnfe.sefaz.ba.gov.br/servicos/nfce/qrcode.aspx?p=${online.chave}|3|2`);
  assert.equal(online.urlChave, 'http://hinternet.sefaz.ba.gov.br/nfce/consulta');
  conferirAssinatura(online.xml, 'infNFe');
  gravar('online-v3', 'nfe_v4.00', online.xml);
  gravar('lote-online', 'enviNFe_v4.00', `<enviNFe xmlns="${NS_NFE}" versao="4.00"><idLote>1</idLote><indSinc>1</indSinc>${online.xml}</enviNFe>`);
});

await passo('NFC-e em contingência off-line (QR Code 3 assinado, com e sem destinatário)', () => {
  const cont = { ...base, contingencia: { dhCont: '2026-11-27T10:10:00-03:00', justificativa: 'SEFAZ indisponível para autorização' }, destinatario: { cpf: '123.456.789-09', nome: 'Fulano' } };
  const off = nfceAssinada(cont, pem, criptoNode);
  assert.equal(off.tpEmis, 9);
  assert.equal(off.chave[34], '9', 'tpEmis na chave');
  assert.notEqual(off.chave, online.chave);
  assert.ok(off.xml.includes('<tpEmis>9</tpEmis>') && off.xml.includes('<dhCont>2026-11-27T10:10:00-03:00</dhCont><xJust>SEFAZ indisponível para autorização</xJust>'));
  const p = off.qrCode.split('?p=')[1].split('|');
  assert.deepEqual(p.slice(0, 7), [off.chave, '3', '2', '27', '31.00', '2', '12345678909']);
  assert.ok(createVerify('RSA-SHA1').update(p.slice(0, 7).join('|'), 'utf8').verify(pem.cert, p[7], 'base64'), 'assinatura do QR Code');
  conferirAssinatura(off.xml, 'infNFe');
  gravar('offline-v3', 'nfe_v4.00', off.xml);
  const semDest = nfceAssinada({ ...cont, destinatario: undefined }, pem, criptoNode);
  const p2 = semDest.qrCode.split('?p=')[1].split('|');
  assert.deepEqual(p2.slice(3, 7), ['27', '31.00', '', ''], 'sem destinatário: só os separadores');
  assert.ok(createVerify('RSA-SHA1').update(p2.slice(0, 7).join('|'), 'utf8').verify(pem.cert, p2[7], 'base64'));
});

await passo('QR Code 2 (CSC) online e off-line, e troca do QR Code sem assinar de novo', () => {
  const csc = { id: '000001', codigo: 'TOKEN-DE-TESTE' };
  const v2 = nfceAssinada(base, pem, criptoNode, { versao: 2, csc });
  const seq = `${v2.chave}|2|2|1`;
  assert.equal(v2.qrCode, `http://hnfe.sefaz.ba.gov.br/servicos/nfce/qrcode.aspx?p=${seq}|${createHash('sha1').update(seq + csc.codigo).digest('hex').toUpperCase()}`);
  const off = nfceAssinada({ ...base, contingencia: { dhCont: base.dhEmi, justificativa: 'Sem comunicação com a SEFAZ' } }, pem, criptoNode, { versao: 2, csc });
  const digHex = Buffer.from(off.digestValue, 'utf8').toString('hex');
  const seqOff = `${off.chave}|2|2|27|31.00|${digHex}|1`;
  assert.ok(off.qrCode.endsWith(`?p=${seqOff}|${createHash('sha1').update(seqOff + csc.codigo).digest('hex').toUpperCase()}`));
  assert.throws(() => nfceAssinada(base, pem, criptoNode, { versao: 2 }), /CSC/);
  gravar('online-v2', 'nfe_v4.00', v2.xml);
  // A UF recusou a versão 3 (407): troca pelo 2 e a assinatura continua valendo
  const q2 = qrCodeNfce({ chave: online.chave, ambiente: 2, uf: 'BA', dhEmi: base.dhEmi, vNF: 31, tpEmis: 1, digestValue: online.digestValue }, { versao: 2, csc }, pem, criptoNode);
  const trocado = trocarQrCode(online.xml, q2);
  assert.ok(trocado.includes(q2.qrCode));
  conferirAssinatura(trocado, 'infNFe');
});

await passo('regime normal: ICMS 00 com FCP, 20 com redução, 60; PIS/COFINS por alíquota; Pix com card', () => {
  const normal: EntradaNfce = {
    ...base,
    ambiente: 1,
    emitente: { ...base.emitente, crt: 3 },
    itens: [
      { ...base.itens[0], descricao: 'Produto A', desconto: 0, icms: { cst: '00', aliquota: 18, fcp: 2 }, pis: { cst: '01', aliquota: 1.65 }, cofins: { cst: '01', aliquota: 7.6 } },
      { ...base.itens[0], codigo: '2', descricao: 'Produto B', desconto: 0, quantidade: 1, valorUnitario: 100, icms: { cst: '20', aliquota: 18, reducaoBase: 33.33 }, pis: { cst: '99' }, cofins: { cst: '99', aliquota: 3 } },
      { ...base.itens[1], icms: { cst: '60' } },
    ],
    pagamentos: [{ meio: '17', valor: 132 }],
  };
  const n = nfceAssinada(normal, pem, criptoNode);
  assert.ok(n.xml.includes('<ICMS00><orig>0</orig><CST>00</CST><modBC>3</modBC><vBC>21.00</vBC><pICMS>18.0000</pICMS><vICMS>3.78</vICMS><pFCP>2.0000</pFCP><vFCP>0.42</vFCP></ICMS00>'));
  assert.ok(n.xml.includes('<pRedBC>33.3300</pRedBC><vBC>66.67</vBC><pICMS>18.0000</pICMS><vICMS>12.00</vICMS>'));
  assert.ok(n.xml.includes('<ICMS60><orig>0</orig><CST>60</CST></ICMS60>'));
  assert.ok(n.xml.includes('<PISAliq><CST>01</CST><vBC>21.00</vBC><pPIS>1.6500</pPIS><vPIS>0.35</vPIS></PISAliq>'));
  assert.ok(n.xml.includes('<COFINSOutr><CST>99</CST><vBC>100.00</vBC><pCOFINS>3.0000</pCOFINS><vCOFINS>3.00</vCOFINS></COFINSOutr>'));
  assert.ok(n.xml.includes('<tPag>17</tPag><vPag>132.00</vPag><card><tpIntegra>2</tpIntegra></card>'));
  assert.deepEqual([n.totais.vBC, n.totais.vICMS, n.totais.vFCP, n.totais.vNF, n.totais.vTroco], [87.67, 15.78, 0.42, 132, 0]);
  assert.ok(!n.xml.includes(TEXTO_HOMOLOGACAO), 'produção: descrição real');
  assert.equal(n.qrCode, `http://nfe.sefaz.ba.gov.br/servicos/nfce/qrcode.aspx?p=${n.chave}|3|1`);
  // IBS/CBS: regime normal leva o grupo (base sem ICMS, PIS e COFINS; 2026: IBS 0,1% UF, 0% município, CBS 0,9%)
  assert.ok(n.xml.includes('<COFINSAliq><CST>01</CST><vBC>21.00</vBC><pCOFINS>7.6000</pCOFINS><vCOFINS>1.60</vCOFINS></COFINSAliq></COFINS><IBSCBS><CST>000</CST><cClassTrib>000001</cClassTrib><gIBSCBS><vBC>14.85</vBC><gIBSUF><pIBSUF>0.1000</pIBSUF><vIBSUF>0.01</vIBSUF></gIBSUF><gIBSMun><pIBSMun>0.0000</pIBSMun><vIBSMun>0.00</vIBSMun></gIBSMun><vIBS>0.01</vIBS><gCBS><pCBS>0.9000</pCBS><vCBS>0.13</vCBS></gCBS></gIBSCBS></IBSCBS></imposto>'), 'IBSCBS do item');
  assert.deepEqual([n.totais.vBCIBSCBS, n.totais.vIBSUF, n.totais.vCBS], [110.85, 0.11, 1.00]);
  assert.ok(n.xml.includes('<IBSCBSTot><vBCIBSCBS>110.85</vBCIBSCBS><gIBS><gIBSUF><vDif>0.00</vDif><vDevTrib>0.00</vDevTrib><vIBSUF>0.11</vIBSUF></gIBSUF>'), 'IBSCBSTot');
  assert.ok(!base.itens.some(() => nfceAssinada(base, pem, criptoNode).xml.includes('<IBSCBS>')), 'Simples: sem o grupo por padrão');
  const reducoes = nfceAssinada(
    {
      ...base,
      ibsCbs: true,
      itens: [
        { ...base.itens[0], ibsCbs: { cst: '200', cClassTrib: '200003', reducaoIbs: 60, reducaoCbs: 60 } },
        { ...base.itens[1], ibsCbs: { cst: '410', cClassTrib: '410001' } },
      ],
    },
    pem,
    criptoNode,
  );
  assert.ok(reducoes.xml.includes('<gIBSUF><pIBSUF>0.1000</pIBSUF><gRed><pRedAliq>60.0000</pRedAliq><pAliqEfet>0.0400</pAliqEfet></gRed><vIBSUF>0.01</vIBSUF></gIBSUF>'), 'CST 200 com redução');
  assert.ok(reducoes.xml.includes('<IBSCBS><CST>410</CST><cClassTrib>410001</cClassTrib></IBSCBS>'), 'CST 410 sem valores');
  gravar('ibscbs-reducao', 'nfe_v4.00', reducoes.xml);
  const isento = nfceAssinada({ ...normal, emitente: { ...normal.emitente, ie: 'Isento' } }, pem, criptoNode);
  assert.ok(isento.xml.includes('<IE>ISENTO</IE><CRT>3</CRT>'), 'IE isento');
  gravar('ie-isento', 'nfe_v4.00', isento.xml);
  gravar('normal', 'nfe_v4.00', n.xml);
  assert.throws(() => nfceAssinada({ ...normal, pagamentos: [{ meio: '01', valor: 10 }] }, pem, criptoNode), /não cobrem/);
});

/* ---------- SEFAZ simulada ---------- */

const recebidos: Record<string, string> = {};
const protocolo = (chave: string, cStat: string, xMotivo: string) =>
  `<protNFe versao="4.00"><infProt><tpAmb>2</tpAmb><verAplic>SVRS202611</verAplic><chNFe>${chave}</chNFe><dhRecbto>2026-11-27T10:16:00-03:00</dhRecbto>` +
  `${cStat === '100' ? '<nProt>329260000000123</nProt>' : ''}<digVal>${online.digestValue}</digVal><cStat>${cStat}</cStat><xMotivo>${xMotivo}</xMotivo></infProt></protNFe>`;
const servidor = http.createServer((req, res) => {
  const partes: Buffer[] = [];
  req.on('data', (p: Buffer) => partes.push(p));
  req.on('end', () => {
    const corpo = Buffer.concat(partes).toString('utf8');
    const dados = corpo.match(/<nfeDadosMsg[^>]*>([\s\S]*)<\/nfeDadosMsg>/)![1];
    recebidos[req.url!] = dados;
    const acao = String(req.headers['content-type']).match(/action="([^"]+)"/)?.[1] ?? '';
    const responder = (xml: string, status = 200) => {
      res.writeHead(status, { 'Content-Type': 'application/soap+xml; charset=utf-8' });
      res.end(`<?xml version="1.0" encoding="utf-8"?><soap:Envelope xmlns:soap="http://www.w3.org/2003/05/soap-envelope"><soap:Body><nfeResultMsg xmlns="${acao.replace(/\/\w+$/, '')}">${xml}</nfeResultMsg></soap:Body></soap:Envelope>`);
    };
    if (req.url === '/status') return responder(`<retConsStatServ xmlns="${NS_NFE}" versao="4.00"><tpAmb>2</tpAmb><verAplic>SVRS</verAplic><cStat>107</cStat><xMotivo>Servico em Operacao</xMotivo><cUF>29</cUF><dhRecbto>2026-11-27T10:00:00-03:00</dhRecbto><tMed>1</tMed></retConsStatServ>`);
    if (req.url === '/autorizacao') {
      const chave = dados.match(/Id="NFe(\d{44})"/)![1];
      const rejeitar = dados.includes('<nNF>999</nNF>');
      return responder(
        `<retEnviNFe xmlns="${NS_NFE}" versao="4.00"><tpAmb>2</tpAmb><verAplic>SVRS</verAplic><cStat>104</cStat><xMotivo>Lote processado</xMotivo><cUF>29</cUF><dhRecbto>2026-11-27T10:16:00-03:00</dhRecbto>` +
          `${rejeitar ? protocolo(chave, '778', 'Rejeicao: Informado NCM inexistente') : protocolo(chave, '100', 'Autorizado o uso da NF-e')}</retEnviNFe>`,
      );
    }
    if (req.url === '/consulta')
      return responder(`<retConsSitNFe xmlns="${NS_NFE}" versao="4.00"><tpAmb>2</tpAmb><verAplic>SVRS</verAplic><cStat>100</cStat><xMotivo>Autorizado o uso da NF-e</xMotivo><cUF>29</cUF><dhRecbto>2026-11-27T10:17:00-03:00</dhRecbto><chNFe>${online.chave}</chNFe>${protocolo(online.chave, '100', 'Autorizado o uso da NF-e')}</retConsSitNFe>`);
    if (req.url === '/evento')
      return responder(
        `<retEnvEvento xmlns="${NS_NFE}" versao="1.00"><idLote>1</idLote><tpAmb>2</tpAmb><verAplic>SVRS</verAplic><cOrgao>29</cOrgao><cStat>128</cStat><xMotivo>Lote de Evento Processado</xMotivo>` +
          `<retEvento versao="1.00"><infEvento><tpAmb>2</tpAmb><verAplic>SVRS</verAplic><cOrgao>29</cOrgao><cStat>135</cStat><xMotivo>Evento registrado e vinculado a NF-e</xMotivo><chNFe>${online.chave}</chNFe>` +
          `<tpEvento>110111</tpEvento><xEvento>Cancelamento registrado</xEvento><nSeqEvento>1</nSeqEvento><dhRegEvento>2026-11-27T10:20:00-03:00</dhRegEvento><nProt>329260000000124</nProt></infEvento></retEvento></retEnvEvento>`,
      );
    if (req.url === '/inutilizacao')
      return responder(
        `<retInutNFe xmlns="${NS_NFE}" versao="4.00"><infInut><tpAmb>2</tpAmb><verAplic>SVRS</verAplic><cStat>102</cStat><xMotivo>Inutilizacao de numero homologado</xMotivo><cUF>29</cUF><ano>26</ano><CNPJ>11222333000181</CNPJ><mod>65</mod><serie>10</serie><nNFIni>124</nNFIni><nNFFin>125</nNFFin><dhRecbto>2026-11-27T10:21:00-03:00</dhRecbto><nProt>329260000000125</nProt></infInut></retInutNFe>`,
      );
    if (req.url === '/fora') return responder('<html>Service Unavailable</html>', 503);
    res.writeHead(404).end();
  });
});
servidor.listen(0);
await new Promise((r) => servidor.once('listening', r));
const local = `http://127.0.0.1:${(servidor.address() as AddressInfo).port}`;
const sefaz = clienteSefazNfce({
  plataforma: plataformaNode(),
  uf: 'BA',
  urls: { 2: { statusServico: `${local}/status`, autorizacao: `${local}/autorizacao`, consultaProtocolo: `${local}/consulta`, recepcaoEvento: `${local}/evento`, inutilizacao: `${local}/inutilizacao` } },
});

try {
  await passo('SEFAZ simulada: status, autorização (nfeProc), rejeição, consulta, cancelamento e inutilização', async () => {
    const st = await sefaz.statusServico(2, pem);
    assert.deepEqual([st.cStat, st.emOperacao], ['107', true]);
    assert.ok(recebidos['/status'].includes('<cUF>29</cUF><xServ>STATUS</xServ>'));
    gravar('status', 'consStatServ_v4.00', recebidos['/status']);

    const aut = await sefaz.autorizar(2, pem, online.xml, '1');
    assert.deepEqual([aut.lote.cStat, aut.protocolo?.cStat, aut.protocolo?.nProt, aut.protocolo?.chave], ['104', '100', '329260000000123', online.chave]);
    assert.ok(aut.nfeProc?.startsWith(`<?xml version="1.0" encoding="UTF-8"?><nfeProc xmlns="${NS_NFE}" versao="4.00"><NFe `));
    gravar('lote-enviado', 'enviNFe_v4.00', recebidos['/autorizacao']);
    gravar('autorizada', 'procNFe_v4.00', aut.nfeProc!);

    const rej = await sefaz.autorizar(2, pem, nfceAssinada({ ...base, numero: 999 }, pem, criptoNode).xml);
    assert.deepEqual([rej.lote.cStat, rej.protocolo?.cStat, rej.nfeProc], ['104', '778', undefined]);

    const cons = await sefaz.consultar(2, pem, online.chave);
    assert.deepEqual([cons.cStat, cons.protocolo?.nProt, cons.eventos.length], ['100', '329260000000123', 0]);
    gravar('consulta', 'consSitNFe_v4.00', recebidos['/consulta']);

    const canc = await sefaz.cancelar(2, pem, { chave: online.chave, cnpj: base.emitente.cnpj, protocolo: '329260000000123', justificativa: 'Venda cancelada a pedido do cliente', dhEvento: '2026-11-27T10:19:00-03:00' });
    assert.deepEqual([canc.cStat, canc.registrado, canc.protocolo], ['135', true, '329260000000124']);
    conferirAssinatura(recebidos['/evento'], 'infEvento');
    gravar('cancelamento-enviado', 'envEventoCancNFe_v1.00', recebidos['/evento']);
    gravar('cancelamento', 'procEventoCancNFe_v1.00', canc.xml!);

    const inut = await sefaz.inutilizar(2, pem, { cnpj: base.emitente.cnpj, serie: 10, inicio: 124, fim: 125, justificativa: 'Numeração pulada por falha do sistema', ano: 2026 });
    assert.deepEqual([inut.cStat, inut.homologada, inut.protocolo], ['102', true, '329260000000125']);
    assert.ok(recebidos['/inutilizacao'].includes('Id="ID2926112223330001816501000000012400000012'));
    conferirAssinatura(recebidos['/inutilizacao'], 'infInut');
    gravar('inutilizacao-enviada', 'inutNFe_v4.00', recebidos['/inutilizacao']);
  });

  await passo('SEFAZ fora do ar: falha de comunicação (não se sabe se recebeu)', async () => {
    const fora = clienteSefazNfce({ plataforma: plataformaNode(), uf: 'BA', urls: { 2: { autorizacao: `${local}/fora`, statusServico: 'http://127.0.0.1:1/nada' } } });
    await assert.rejects(fora.autorizar(2, pem, online.xml), (e: Error) => e.name === 'FalhaComunicacao' && /503/.test(e.message));
    await assert.rejects(fora.statusServico(2, pem), (e: Error) => e.name === 'FalhaComunicacao' && /Não foi possível acessar a SEFAZ/.test(e.message));
  });
} finally {
  servidor.close();
}

await passo('XML conferidos com os esquemas oficiais (XSD)', () => {
  const r = spawnSync('python', [path.join(aqui, 'validar_xsd.py'), saida], { encoding: 'utf8' });
  if (r.error) throw new Error(`Python indisponível para validar os esquemas: ${r.error.message}`);
  process.stdout.write(r.stdout.replace(/^/gm, '    '));
  assert.equal(r.status, 0, r.stderr || 'há XML fora do esquema');
});

console.log(`\n${passos} verificações OK`);
