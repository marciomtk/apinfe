"""Valida XMLs contra os esquemas oficiais da NF-e/NFC-e (pacotes/fiscal/esquemas/nfe).

Uso: python validar_xsd.py <pasta> — cada arquivo <nome>.<esquema>.xml é validado contra <esquema>.xsd
(ex.: online.nfe_v4.00.xml contra nfe_v4.00.xsd). Sai com código 1 se algum for inválido.
"""
import os
import sys

from lxml import etree

ESQUEMAS = os.path.join(os.path.dirname(os.path.abspath(__file__)), '..', 'esquemas', 'nfe')


def main(pasta):
    cache = {}
    falhas = 0
    for nome in sorted(os.listdir(pasta)):
        if not nome.endswith('.xml'):
            continue
        partes = nome[:-4].split('.', 1)
        if len(partes) != 2:
            continue
        esquema = partes[1] + '.xsd'
        if esquema not in cache:
            cache[esquema] = etree.XMLSchema(etree.parse(os.path.join(ESQUEMAS, esquema)))
        doc = etree.parse(os.path.join(pasta, nome))
        if cache[esquema].validate(doc):
            print(f'ok      {nome}')
        else:
            falhas += 1
            print(f'INVÁLIDO {nome}')
            for erro in cache[esquema].error_log:
                print(f'   linha {erro.line}: {erro.message}')
    sys.exit(1 if falhas else 0)


if __name__ == '__main__':
    main(sys.argv[1])
