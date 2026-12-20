"use strict";

const AdmZip = require("adm-zip");

const mime = "application/vnd.openxmlformats-officedocument.wordprocessingml.document";
const xml = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>';
const escape = value => String(value).replace(/[\x00-\x08\x0B\x0C\x0E-\x1F]/g, "")
  .replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");

function paragraph(text, { size = 22, color = "243752", bold = false, fill, keep = false, before = 0 } = {}) {
  return `<w:p><w:pPr>${keep ? "<w:keepNext/>" : ""}<w:keepLines/>
    ${fill ? `<w:shd w:val="clear" w:fill="${fill}"/>` : ""}
    <w:spacing w:before="${before}" w:after="90" w:line="285" w:lineRule="auto"/>
    <w:ind w:left="140" w:right="140"/></w:pPr>
    <w:r><w:rPr><w:rFonts w:ascii="Arial" w:hAnsi="Arial"/>${bold ? "<w:b/>" : ""}
    <w:color w:val="${color}"/><w:sz w:val="${size}"/><w:lang w:val="vi-VN"/></w:rPr>
    <w:t xml:space="preserve">${escape(text)}</w:t></w:r></w:p>`;
}

module.exports = function campusDocument({ code, title, reference, name, email, address, sections, kind }) {
  const zip = new AdmZip();
  const add = (path, body) => zip.addFile(path, Buffer.from(xml + body, "utf8"));
  add("[Content_Types].xml", `<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">
    <Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>
    <Override PartName="/word/document.xml" ContentType="${mime}.main+xml"/></Types>`);
  add("_rels/.rels", `<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
    <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/></Relationships>`);
  const blocks = [
    paragraph("EDUX     /     QUẢN LÝ ĐÀO TẠO", { bold: true, color: "FFFFFF", fill: "172D54", keep: true }),
    paragraph(title, { size: 36, bold: true, before: 200, keep: true }),
    paragraph(`${code}    •    ${reference}`, { size: 20, bold: true, color: "B44709", keep: true }),
    paragraph(name, { size: 25, bold: true, fill: "EFF4FA", before: 120 }),
    paragraph(`Địa chỉ: ${address || "Cập nhật tại hồ sơ cơ sở"}`),
    paragraph(`Email quản trị: ${email}`),
    ...sections.flatMap(([heading, body], i) => [
      paragraph(`0${i + 1}    ${heading}`, { size: 24, color: "B44709", bold: true, before: 145, keep: true }),
      paragraph(body),
    ]),
    paragraph("EDUX    /    Tài liệu triển khai dành cho cơ sở • Không phải biên lai thanh toán", {
      before: 220, size: 18, color: "455977", fill: "EFF4FA",
    }),
  ];
  add("word/document.xml", `<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">
    <w:body>${blocks.join("")}<w:sectPr><w:pgSz w:w="11906" w:h="16838"/>
    <w:pgMar w:top="1050" w:right="1200" w:bottom="1050" w:left="1200" w:header="540" w:footer="540" w:gutter="0"/>
    </w:sectPr></w:body></w:document>`);
  return { filename: `EDUX-${String(code).replace(/[^A-Za-z0-9-]/g, "-")}-${kind === "verification" ? "thoa-thuan" : "hop-dong"}.docx`,
    content: zip.toBuffer().toString("base64") };
};
