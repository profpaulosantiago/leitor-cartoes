"""
Converte fotos (.jpg/.png) em .pgm (tons de cinza) para o teste em Node.

Uso:
    python3 testes/converter_fotos.py <pasta_com_fotos>
    node testes/testar_leitura.js <pasta_com_fotos>

Use a pasta testes/fotos-reais/ para fotos de cartões reais:
ela está no .gitignore e não vai para o GitHub.
"""
import os
import sys

import cv2


def main(pasta):
    n = 0
    for nome in sorted(os.listdir(pasta)):
        base, ext = os.path.splitext(nome)
        if ext.lower() not in (".jpg", ".jpeg", ".png"):
            continue
        img = cv2.imread(os.path.join(pasta, nome), cv2.IMREAD_GRAYSCALE)
        if img is None:
            print("Não consegui abrir:", nome)
            continue
        maior = max(img.shape)
        if maior > 2400:
            f = 2400 / maior
            img = cv2.resize(img, None, fx=f, fy=f, interpolation=cv2.INTER_AREA)
        cv2.imwrite(os.path.join(pasta, base + ".pgm"), img)
        n += 1
    print(f"{n} foto(s) convertida(s).")


if __name__ == "__main__":
    if len(sys.argv) < 2:
        print(__doc__)
        sys.exit(1)
    main(sys.argv[1])
