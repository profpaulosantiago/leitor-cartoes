"""
Gera fotos simuladas de cartões-resposta preenchidos, para testar o leitor.

Uso:
    python3 testes/gerar_cartoes.py <gabarito.pdf> <pasta_saida> [quantidade] [semente]

Para cada cartão grava:
    cartao_NN.jpg   foto simulada (para ver)
    cartao_NN.pgm   a mesma foto em tons de cinza (lida pelo teste em Node)
e um arquivo esperado.json com o que deveria ser lido.

Requer: python3, numpy, opencv-python e pdftoppm (poppler-utils).
"""
import json
import os
import subprocess
import sys
import tempfile

import cv2
import numpy as np

DPI = 300
MM = DPI / 25.4

# Mesmas posições de js/layout.js (mm)
MAT_COLS = [16.066, 21.717, 27.368]
LINHAS = [13.208, 18.859, 24.574, 30.226, 35.877, 41.593, 47.244, 52.959, 58.61, 64.262]
Q_COLS = [61.404, 67.12, 72.771, 78.422, 84.138]
RAIO = 2.066
ALTS = "ABCDE"


def renderizar(pdf):
    with tempfile.TemporaryDirectory() as d:
        subprocess.run(["pdftoppm", "-r", str(DPI), "-png", pdf, os.path.join(d, "c")], check=True)
        nome = [f for f in os.listdir(d) if f.endswith(".png")][0]
        return cv2.imread(os.path.join(d, nome))


def marcar(img, cx, cy, rng, tipo):
    x, y = int(cx * MM), int(cy * MM)
    r = RAIO * MM
    if tipo == "caneta":
        cor = tuple(int(v) for v in rng.integers(20, 70, 3))
        rr = int(r * rng.uniform(0.75, 0.95))
        cv2.ellipse(img, (x + int(rng.integers(-2, 3)), y + int(rng.integers(-2, 3))),
                    (rr, int(rr * rng.uniform(0.85, 1.0))), float(rng.uniform(0, 180)), 0, 360, cor, -1, cv2.LINE_AA)
    elif tipo == "lapis":
        cor = (int(rng.integers(110, 140)),) * 3
        rr = int(r * 0.8)
        cv2.circle(img, (x, y), rr, cor, -1, cv2.LINE_AA)
    elif tipo == "x":
        cor = (40, 40, 60)
        d = int(r * 0.7)
        cv2.line(img, (x - d, y - d), (x + d, y + d), cor, 3, cv2.LINE_AA)
        cv2.line(img, (x - d, y + d), (x + d, y - d), cor, 3, cv2.LINE_AA)


def escrever_digitos(img, final):
    for i, d in enumerate(final):
        x = int((14.0 + i * 5.7) * MM)
        y = int(9.6 * MM)
        cv2.putText(img, d, (x, y), cv2.FONT_HERSHEY_SIMPLEX, 1.1, (60, 40, 30), 2, cv2.LINE_AA)


def gerar(pdf, saida, n, semente=7):
    rng = np.random.default_rng(semente)
    base = renderizar(pdf)
    os.makedirs(saida, exist_ok=True)
    esperado = {}
    for k in range(n):
        img = base.copy()
        final = "".join(str(v) for v in rng.integers(0, 10, 3))
        for c, d in enumerate(final):
            marcar(img, MAT_COLS[c], LINHAS[int(d)], rng, "caneta")
        escrever_digitos(img, final)

        respostas = []
        for q in range(10):
            sorte = rng.random()
            if sorte < 0.07:
                respostas.append("-")
                continue
            a = int(rng.integers(0, 5))
            if sorte < 0.12:
                b = (a + int(rng.integers(1, 5))) % 5
                marcar(img, Q_COLS[a], LINHAS[q], rng, "caneta")
                marcar(img, Q_COLS[b], LINHAS[q], rng, "caneta")
                respostas.append("*")
                continue
            tipo = "lapis" if sorte < 0.17 else "caneta"
            marcar(img, Q_COLS[a], LINHAS[q], rng, tipo)
            respostas.append(ALTS[a])

        # Cartão dentro de uma folha de prova (margem branca + linhas de texto)
        h, w = img.shape[:2]
        m = int(12 * MM)
        folha = np.full((h + 2 * m, w + 2 * m + int(40 * MM), 3), 250, np.uint8)
        folha[m:m + h, m:m + w] = img
        for yy in range(int(4 * MM), folha.shape[0], int(6 * MM)):
            if m - 10 < yy < m + h + 10:
                continue
            cv2.line(folha, (int(5 * MM), yy), (folha.shape[1] - int(5 * MM), yy), (120, 120, 120), 2)

        rot = 0
        if k % 9 == 4:
            folha = cv2.rotate(folha, cv2.ROTATE_180); rot = 180
        elif k % 9 == 7:
            folha = cv2.rotate(folha, cv2.ROTATE_90_CLOCKWISE); rot = 90

        # Perspectiva sobre um fundo de mesa
        fh, fw = folha.shape[:2]
        W, H = 1600, 2000
        escala = rng.uniform(0.55, 0.95) * min(W / fw, H / fh)
        cx, cy = W / 2 + rng.uniform(-80, 80), H / 2 + rng.uniform(-100, 100)
        hw, hh = fw * escala / 2, fh * escala / 2
        j = 0.07 * min(hw, hh)
        dst = np.float32([
            [cx - hw + rng.uniform(-j, j), cy - hh + rng.uniform(-j, j)],
            [cx + hw + rng.uniform(-j, j), cy - hh + rng.uniform(-j, j)],
            [cx + hw + rng.uniform(-j, j), cy + hh + rng.uniform(-j, j)],
            [cx - hw + rng.uniform(-j, j), cy + hh + rng.uniform(-j, j)],
        ])
        ang = np.deg2rad(rng.uniform(-12, 12))
        rotm = np.array([[np.cos(ang), -np.sin(ang)], [np.sin(ang), np.cos(ang)]])
        dst = ((dst - [cx, cy]) @ rotm.T + [cx, cy]).astype(np.float32)
        src = np.float32([[0, 0], [fw, 0], [fw, fh], [0, fh]])
        M = cv2.getPerspectiveTransform(src, dst)
        fundo = np.full((H, W, 3), (95, 110, 125), np.uint8)
        fundo = cv2.add(fundo, rng.integers(0, 20, (H, W, 3), dtype=np.uint8))
        foto = cv2.warpPerspective(folha, M, (W, H), dst=fundo, borderMode=cv2.BORDER_TRANSPARENT)

        # Luz desigual, desfoque, ruído, compressão
        gx = np.linspace(rng.uniform(0.55, 0.85), rng.uniform(0.95, 1.1), W)[None, :]
        gy = np.linspace(rng.uniform(0.75, 1.0), rng.uniform(0.9, 1.1), H)[:, None]
        foto = np.clip(foto.astype(np.float32) * (gx * gy)[..., None], 0, 255)
        sombra_x = int(rng.uniform(0.2, 0.8) * W)
        foto[:, sombra_x:] *= rng.uniform(0.75, 1.0)
        foto = cv2.GaussianBlur(foto.astype(np.uint8), (0, 0), rng.uniform(0.6, 1.6))
        foto = np.clip(foto + rng.normal(0, 4, foto.shape), 0, 255).astype(np.uint8)
        _, jpg = cv2.imencode(".jpg", foto, [cv2.IMWRITE_JPEG_QUALITY, 80])
        foto = cv2.imdecode(jpg, cv2.IMREAD_COLOR)

        nome = f"cartao_{k:02d}"
        cv2.imwrite(os.path.join(saida, nome + ".jpg"), foto)
        cv2.imwrite(os.path.join(saida, nome + ".pgm"), cv2.cvtColor(foto, cv2.COLOR_BGR2GRAY))
        esperado[nome] = {"final": final, "respostas": "".join(respostas), "rotacao": rot}

    with open(os.path.join(saida, "esperado.json"), "w", encoding="utf-8") as f:
        json.dump(esperado, f, indent=2, ensure_ascii=False)
    print(f"{n} cartões gerados em {saida}")


if __name__ == "__main__":
    if len(sys.argv) < 3:
        print(__doc__)
        sys.exit(1)
    gerar(sys.argv[1], sys.argv[2], int(sys.argv[3]) if len(sys.argv) > 3 else 30,
          int(sys.argv[4]) if len(sys.argv) > 4 else 7)
