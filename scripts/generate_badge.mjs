#!/usr/bin/env node
/**
 * Stage 5: QR Code & FB Marketplace / Mudah.my Listing Cover Badge Generator.
 *
 * Uses qrcode, sharp, and @napi-rs/canvas (all prebuilt Windows binaries) to produce:
 *   1. qr.png             - Clean scannable QR code card for WhatsApp/Mudah delivery
 *   2. listing-badge.png  - 1080x1080 cover badge ("3D Walkthrough Available — PM for Link")
 *                           with optional room photo background (poster.jpg)
 *
 * Usage:
 *   node scripts/generate_badge.mjs \
 *     --url "https://tours.example.com/tour/pilot-room" \
 *     --out-dir listings/pilot-room/output \
 *     --photo listings/pilot-room/output/poster.jpg \
 *     --title "Master Room — Subang Jaya"
 */

import fs from "node:fs";
import path from "node:path";
import { parseArgs } from "node:util";
import QRCode from "qrcode";
import sharp from "sharp";
import { createCanvas, loadImage } from "@napi-rs/canvas";

function drawRoundedRect(ctx, x, y, width, height, radius) {
  const r = Math.min(radius, width / 2, height / 2);
  ctx.beginPath();
  ctx.moveTo(x + r, y);
  ctx.lineTo(x + width - r, y);
  ctx.quadraticCurveTo(x + width, y, x + width, y + r);
  ctx.lineTo(x + width, y + height - r);
  ctx.quadraticCurveTo(x + width, y + height, x + width - r, y + height);
  ctx.lineTo(x + r, y + height);
  ctx.quadraticCurveTo(x, y + height, x, y + height - r);
  ctx.lineTo(x, y + r);
  ctx.quadraticCurveTo(x, y, x + r, y);
  ctx.closePath();
}

function truncateText(ctx, text, maxWidth) {
  if (ctx.measureText(text).width <= maxWidth) return text;
  let trimmed = text;
  while (trimmed.length > 3 && ctx.measureText(`${trimmed}...`).width > maxWidth) {
    trimmed = trimmed.slice(0, -1);
  }
  return `${trimmed}...`;
}

async function generateQrPng(url, outQrPath, title) {
  const qrBuffer = await QRCode.toBuffer(url, {
    type: "png",
    width: 560,
    margin: 2,
    errorCorrectionLevel: "M",
    color: {
      dark: "#0f172a",
      light: "#ffffff",
    },
  });

  // Render a crisp 720x820 WhatsApp-ready QR card
  const width = 720;
  const height = 820;
  const canvas = createCanvas(width, height);
  const ctx = canvas.getContext("2d");

  ctx.fillStyle = "#ffffff";
  ctx.fillRect(0, 0, width, height);

  // Subtle border
  ctx.strokeStyle = "#e2e8f0";
  ctx.lineWidth = 4;
  drawRoundedRect(ctx, 16, 16, width - 32, height - 32, 28);
  ctx.stroke();

  // Top label
  ctx.fillStyle = "#0f172a";
  ctx.font = 'bold 34px "Segoe UI", Arial, sans-serif';
  ctx.textAlign = "center";
  ctx.fillText("Scan for 3D Room Walkthrough", width / 2, 82);

  // QR image
  const qrImg = await loadImage(qrBuffer);
  ctx.drawImage(qrImg, (width - 560) / 2, 112, 560, 560);

  // Bottom caption (no raw URL spam; clean title + hint)
  ctx.fillStyle = "#334155";
  ctx.font = '600 26px "Segoe UI", Arial, sans-serif';
  const caption = title ? truncateText(ctx, title, width - 96) : "Walk inside the room on your phone";
  ctx.fillText(caption, width / 2, 722);

  ctx.fillStyle = "#64748b";
  ctx.font = '500 21px "Segoe UI", Arial, sans-serif';
  ctx.fillText("No app download needed • Opens in phone browser", width / 2, 764);

  fs.mkdirSync(path.dirname(outQrPath), { recursive: true });
  const finalBuf = await sharp(canvas.toBuffer("image/png"))
    .png({ compressionLevel: 9 })
    .toBuffer();
  fs.writeFileSync(outQrPath, finalBuf);
  return qrBuffer;
}

async function generateListingBadge({ outBadgePath, photoPath, title, qrBuffer, includeQrOnBadge }) {
  const size = 1080;
  const canvas = createCanvas(size, size);
  const ctx = canvas.getContext("2d");

  const hasPhoto = Boolean(photoPath && fs.existsSync(photoPath));

  if (hasPhoto) {
    // Use sharp to smart-crop room photo to 1080x1080 with gentle enhancement
    const bgBuf = await sharp(photoPath)
      .rotate()
      .resize(size, size, { fit: "cover", position: "attention" })
      .jpeg({ quality: 92 })
      .toBuffer();
    const bgImg = await loadImage(bgBuf);
    ctx.drawImage(bgImg, 0, 0, size, size);

    // Top subtle vignette for pill legibility
    const topGrad = ctx.createLinearGradient(0, 0, 0, 240);
    topGrad.addColorStop(0, "rgba(15, 23, 42, 0.58)");
    topGrad.addColorStop(1, "rgba(15, 23, 42, 0.0)");
    ctx.fillStyle = topGrad;
    ctx.fillRect(0, 0, size, 240);

    // Bottom dark gradient scrim for headline legibility
    const botGrad = ctx.createLinearGradient(0, size * 0.48, 0, size);
    botGrad.addColorStop(0, "rgba(15, 23, 42, 0.0)");
    botGrad.addColorStop(0.45, "rgba(15, 23, 42, 0.72)");
    botGrad.addColorStop(1, "rgba(15, 23, 42, 0.94)");
    ctx.fillStyle = botGrad;
    ctx.fillRect(0, size * 0.48, size, size * 0.52);
  } else {
    // Clean modern dark slate gradient when no room photo is provided
    const bgGrad = ctx.createLinearGradient(0, 0, size, size);
    bgGrad.addColorStop(0, "#0f172a");
    bgGrad.addColorStop(0.55, "#1e293b");
    bgGrad.addColorStop(1, "#064e3b");
    ctx.fillStyle = bgGrad;
    ctx.fillRect(0, 0, size, size);

    // Subtle architectural grid lines
    ctx.strokeStyle = "rgba(255, 255, 255, 0.06)";
    ctx.lineWidth = 2;
    for (let x = 90; x < size; x += 90) {
      ctx.beginPath();
      ctx.moveTo(x, 0);
      ctx.lineTo(x, size);
      ctx.stroke();
    }
    for (let y = 90; y < size; y += 90) {
      ctx.beginPath();
      ctx.moveTo(0, y);
      ctx.lineTo(size, y);
      ctx.stroke();
    }

    // Center 360 icon ring
    ctx.strokeStyle = "rgba(16, 185, 129, 0.45)";
    ctx.lineWidth = 10;
    ctx.beginPath();
    ctx.arc(size / 2, 410, 120, 0, Math.PI * 2);
    ctx.stroke();

    ctx.fillStyle = "#ecfdf5";
    ctx.font = 'bold 64px "Segoe UI", Arial, sans-serif';
    ctx.textAlign = "center";
    ctx.fillText("3D", size / 2, 432);
  }

  // Top-left interactive badge pill
  const pillX = 52;
  const pillY = 52;
  const pillW = 390;
  const pillH = 66;
  ctx.fillStyle = "rgba(16, 185, 129, 0.94)";
  drawRoundedRect(ctx, pillX, pillY, pillW, pillH, 33);
  ctx.fill();

  ctx.fillStyle = "#ffffff";
  ctx.font = 'bold 28px "Segoe UI", Arial, sans-serif';
  ctx.textAlign = "center";
  ctx.fillText("360° INTERACTIVE 3D", pillX + pillW / 2, pillY + 43);

  // Bottom text card area (reserve right side if QR is embedded)
  const leftPad = 56;
  const rightReserve = includeQrOnBadge && qrBuffer ? 260 : 56;
  const textMaxW = size - leftPad - rightReserve;

  ctx.textAlign = "left";

  if (title) {
    ctx.fillStyle = "#a7f3d0";
    ctx.font = '600 32px "Segoe UI", Arial, sans-serif';
    ctx.fillText(truncateText(ctx, title, textMaxW), leftPad, 792);
  }

  // Primary headline: "3D Walkthrough Available"
  ctx.fillStyle = "#ffffff";
  ctx.font = 'bold 62px "Segoe UI", Arial, sans-serif';
  ctx.fillText(truncateText(ctx, "3D Walkthrough Available", textMaxW), leftPad, 874);

  // Prominent callout pill: "PM for Link" (Marketplace/Mudah link-safe!)
  const ctaY = 910;
  const ctaH = 82;
  const ctaText = "PM for Link  •  Walk Inside on Your Phone";
  ctx.font = 'bold 32px "Segoe UI", Arial, sans-serif';
  const measured = ctx.measureText(ctaText).width;
  const ctaW = Math.min(textMaxW, measured + 64);

  ctx.fillStyle = "#10b981";
  drawRoundedRect(ctx, leftPad, ctaY, ctaW, ctaH, 20);
  ctx.fill();

  ctx.fillStyle = "#ffffff";
  ctx.fillText(truncateText(ctx, ctaText, ctaW - 44), leftPad + 28, ctaY + 52);

  // Optional embedded QR inset in bottom-right
  if (includeQrOnBadge && qrBuffer) {
    const qrBox = 200;
    const qrX = size - qrBox - 44;
    const qrY = size - qrBox - 52;
    ctx.fillStyle = "#ffffff";
    drawRoundedRect(ctx, qrX - 12, qrY - 12, qrBox + 24, qrBox + 24, 20);
    ctx.fill();
    const qrImg = await loadImage(qrBuffer);
    ctx.drawImage(qrImg, qrX, qrY, qrBox, qrBox);
  }

  fs.mkdirSync(path.dirname(outBadgePath), { recursive: true });
  const outBuf = await sharp(canvas.toBuffer("image/png"))
    .png({ compressionLevel: 9 })
    .toBuffer();
  fs.writeFileSync(outBadgePath, outBuf);
}

async function main() {
  const { values } = parseArgs({
    options: {
      url: { type: "string", default: "" },
      "out-dir": { type: "string", default: "." },
      "out-qr": { type: "string", default: "" },
      "out-badge": { type: "string", default: "" },
      photo: { type: "string", default: "" },
      title: { type: "string", default: "" },
      "qr-on-badge": { type: "boolean", default: false },
      help: { type: "boolean", short: "h", default: false },
    },
    strict: true,
  });

  if (values.help) {
    console.log(
      [
        "Usage: node scripts/generate_badge.mjs --url <tour-url> --out-dir <dir> [options]",
        "",
        "Options:",
        "  --url <url>        Live tour URL encoded into qr.png",
        "  --out-dir <dir>    Output directory (default: .)",
        "  --out-qr <file>    Custom output path for qr.png",
        "  --out-badge <file> Custom output path for listing-badge.png",
        "  --photo <file>     Optional room photo background (e.g. poster.jpg)",
        "  --title <text>     Optional listing title overlay",
        "  --qr-on-badge      Also embed compact QR in bottom-right of listing-badge.png",
      ].join("\n")
    );
    process.exit(0);
  }

  const outDir = path.resolve(values["out-dir"]);
  const outQrPath = values["out-qr"] ? path.resolve(values["out-qr"]) : path.join(outDir, "qr.png");
  const outBadgePath = values["out-badge"]
    ? path.resolve(values["out-badge"])
    : path.join(outDir, "listing-badge.png");
  const photoPath = values.photo ? path.resolve(values.photo) : "";
  const url = values.url || "https://tours.example.com/tour/pilot-room";

  if (!values.url) {
    console.warn(`[WARN] --url not specified; generating QR for placeholder URL: ${url}`);
  }

  const qrBuffer = await generateQrPng(url, outQrPath, values.title);
  console.log(`[Stage 5] Generated QR code: ${outQrPath}`);

  await generateListingBadge({
    outBadgePath,
    photoPath,
    title: values.title,
    qrBuffer,
    includeQrOnBadge: values["qr-on-badge"],
  });
  console.log(
    `[Stage 5] Generated listing badge: ${outBadgePath}${photoPath && fs.existsSync(photoPath) ? ` (photo: ${path.basename(photoPath)})` : " (clean gradient card)"}`
  );
}

main().catch((err) => {
  console.error("[ERROR] generate_badge.mjs failed:", err);
  process.exit(1);
});
