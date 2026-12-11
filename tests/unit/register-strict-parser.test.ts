import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { readRegisterDocument, readStrictNaxmlJournal } from "../../packages/integrations/src/register/index";
import { readDocuments } from "../../apps/web/lib/register";

const wrap = (events: string) => `<NAXML-POSJournal version="3.4"><JournalReport>${events}</JournalReport></NAXML-POSJournal>`;
const line = '<TransactionLine status="normal"><ItemLine><Description>Fixture item</Description><MerchandiseCode>GROCERY</MerchandiseCode><SalesQuantity>1</SalesQuantity><SalesAmount>10.00</SalesAmount></ItemLine></TransactionLine>';
const tender = '<TransactionLine status="normal"><TenderInfo><Tender><TenderCode>cash</TenderCode></Tender><TenderAmount>10.50</TenderAmount><ChangeFlag>no</ChangeFlag></TenderInfo></TransactionLine>';
const summary = '<TransactionSummary><TransactionTotalTaxNetAmount>0.50</TransactionTotalTaxNetAmount><TransactionTotalGrandAmount direction="Collected">10.50</TransactionTotalGrandAmount></TransactionSummary>';
const event = `<SaleEvent><RegisterID>1</RegisterID><EventSequenceID>42</EventSequenceID><CashierID>7</CashierID><ReceiptDate>2026-12-10</ReceiptDate><ReceiptTime>09:02:03</ReceiptTime><TransactionDetailGroup>${line}${tender}</TransactionDetailGroup>${summary}</SaleEvent>`;
const parse = (input = event) => readStrictNaxmlJournal(wrap(input), "journal.xml");
function refused(input: string) {
  const result = parse(input);
  expect(result.transactions).toEqual([]);
  expect(result.problem).toMatch(/^strict-v1: /u);
  expect(result.problem?.length).toBeLessThan(160);
}

describe("default-off strict register document reader", () => {
  it("preserves legacy parsing by default and only tags server-selected strict documents", () => {
    const original = readFileSync("tests/fixtures/register/synthetic-pjr.xml", "utf8");
    expect(readRegisterDocument("naxml_pjr", original, "a.xml").transactions).toHaveLength(4);
    expect(readRegisterDocument("naxml_pjr", original, "a.xml", { strict: false }).transactions).toHaveLength(4);
    expect(readRegisterDocument("naxml_pjr", original, "a.xml", { strict: true }).transactions).toEqual([]);
    expect(readDocuments("naxml_pjr", [{ key: "a.xml", content: wrap(event) }])[0]).not.toHaveProperty("validation_profile");
    expect(readDocuments("naxml_pjr", [{ key: "a.xml", content: wrap(event) }], { strict: true })[0])
      .toMatchObject({ validation_profile: "strict-v1", problem: null, transactions: [{ total_minor: 1050, tax_minor: 50 }] });
  });

  it("requires native identity and full valid source clocks, independent of an export filename", () => {
    const result = parse();
    expect(result.problem).toBeNull();
    expect(result.transactions[0]).toMatchObject({ source_key: "r1:42:2026-12-10:sale", occurred_local: "2026-12-10T09:02:03", total_minor: 1050, tax_minor: 50 });
    expect(readStrictNaxmlJournal(wrap(event), "renamed.xml")).toEqual(result);
    refused(event.replace('<EventSequenceID>42</EventSequenceID>', ''));
    refused(event.replace('<RegisterID>1</RegisterID>', ''));
    refused(event.replace('<RegisterID>1</RegisterID>', '<RegisterID>1:42</RegisterID>'));
    refused(event.replace('<ReceiptTime>09:02:03</ReceiptTime>', ''));
    refused(event.replace('09:02:03', '09:02:03Z'));
    refused(event.replace('2026-12-10', '2026-02-30'));
  });

  it("requires explicit exact total and tax; an observed zero remains zero", () => {
    refused(event.replace('<TransactionTotalTaxNetAmount>0.50</TransactionTotalTaxNetAmount>', ''));
    refused(event.replace('<TransactionTotalGrandAmount direction="Collected">10.50</TransactionTotalGrandAmount>', ''));
    refused(event.replaceAll('10.50', '10.505'));
    const zeroTax = event.replace('0.50</TransactionTotalTaxNetAmount>', '0</TransactionTotalTaxNetAmount>').replaceAll('10.50', '10.00');
    expect(parse(zeroTax)).toMatchObject({ problem: null, transactions: [{ total_minor: 1000, tax_minor: 0 }] });
  });

  it("retains full supported quantity precision and never truncates or supplies a missing quantity", () => {
    const precise = event.replace('<SalesQuantity>1</SalesQuantity>', '<SalesQuantity>1.12345678</SalesQuantity>');
    expect(parse(precise).transactions[0]?.lines[0]?.qty).toBe('1.12345678');
    refused(event.replace('<SalesQuantity>1</SalesQuantity>', ''));
    refused(event.replace('<SalesQuantity>1</SalesQuantity>', '<SalesQuantity>1.123456789</SalesQuantity>'));
    refused(event.replace('<SalesAmount>10.00</SalesAmount>', '<SalesAmount>broken</SalesAmount>'));
    refused(event.replace('<TenderAmount>10.50</TenderAmount>', '<TenderAmount>broken</TenderAmount>'));
  });

  it("does not silently skip unknown event, line, tender, tax or discount semantics", () => {
    refused(event.replace('SaleEvent', 'UnknownEvent').replace('</SaleEvent>', '</UnknownEvent>'));
    refused(event.replace('ItemLine', 'FuelPrepayLine').replace('</ItemLine>', '</FuelPrepayLine>'));
    refused(event.replace('</TransactionDetailGroup>', '<TransactionLine><DiscountLine><Amount>1.00</Amount></DiscountLine></TransactionLine></TransactionDetailGroup>'));
    refused(event.replace('cash</TenderCode>', 'unknownTender</TenderCode>'));
    refused(event.replace('<ChangeFlag>no</ChangeFlag>', ''));
    refused(event.replace('</ItemLine>', '<UnmappedAmount>99.00</UnmappedAmount></ItemLine>'));
    refused(event.replace('</TransactionDetailGroup>', '<TransactionLine><TransactionTax><TaxCollectedAmount>broken</TaxCollectedAmount></TransactionTax></TransactionLine></TransactionDetailGroup>'));
    refused(event + '<FinancialEvent><Amount>200</Amount></FinancialEvent>');
    refused(event + '<VoidEvent/>');
  });

  it("rejects mismatched source totals, details and tenders instead of deriving a replacement amount", () => {
    refused(event.replace('<SalesAmount>10.00</SalesAmount>', '<SalesAmount>9.00</SalesAmount>'));
    refused(event.replace('<TenderAmount>10.50</TenderAmount>', '<TenderAmount>11.00</TenderAmount>'));
    refused(event.replace('</TransactionDetailGroup>', '<TransactionLine><TransactionTax><TaxCollectedAmount>0.49</TaxCollectedAmount></TransactionTax></TransactionLine></TransactionDetailGroup>'));
    refused(event.replace('</TransactionSummary>', '<TransactionTotalNetAmount>9.00</TransactionTotalNetAmount></TransactionSummary>'));
    refused(event.replace('10.50</TransactionTotalGrandAmount>', '1000000001</TransactionTotalGrandAmount>'));
  });

  it("quarantines the whole document if any sibling is incomplete or repeats a native identity", () => {
    refused(event + event.replace('42</EventSequenceID>', '43</EventSequenceID>').replace('<SalesQuantity>1</SalesQuantity>', ''));
    refused(event + event);
    refused(event + event.replaceAll('10.50', '11.50').replace('10.00</SalesAmount>', '11.00</SalesAmount>'));
    expect(parse(event + event.replace('42</EventSequenceID>', '43</EventSequenceID>')).transactions).toHaveLength(2);
  });

  it("normalizes only the explicit supported positive-magnitude refund convention, once", () => {
    const refund = event.replaceAll('SaleEvent', 'RefundEvent').replace('direction="Collected"', 'direction="Refunded"').replace('<ChangeFlag>no</ChangeFlag>', '<ChangeFlag>yes</ChangeFlag>');
    expect(parse(refund)).toMatchObject({ problem: null, transactions: [{ kind: 'refund', total_minor: -1050, tax_minor: -50, lines: [{ amount_minor: 1000 }], tenders: [{ amount_minor: 1050, change: true }] }] });
    refused(refund.replace('direction="Refunded"', 'direction="Collected"'));
    refused(refund.replace('direction="Refunded"', ''));
    refused(refund.replace('10.50</TransactionTotalGrandAmount>', '-10.50</TransactionTotalGrandAmount>'));
    refused(refund.replace('10.00</SalesAmount>', '-10.00</SalesAmount>'));
    refused(refund.replace('0.50</TransactionTotalTaxNetAmount>', '-0.50</TransactionTotalTaxNetAmount>'));
  });

  it("requires explicit zero for a no-sale and preserves line voids without adding their amount", () => {
    const noSale = '<NoSaleEvent><RegisterID>1</RegisterID><EventSequenceID>44</EventSequenceID><ReceiptDate>2026-12-10</ReceiptDate><ReceiptTime>09:02:03</ReceiptTime><TransactionSummary><TransactionTotalTaxNetAmount>0</TransactionTotalTaxNetAmount><TransactionTotalGrandAmount>0</TransactionTotalGrandAmount></TransactionSummary></NoSaleEvent>';
    expect(parse(noSale)).toMatchObject({ problem: null, transactions: [{ kind: 'no_sale', total_minor: 0, tax_minor: 0 }] });
    refused(noSale.replace('<TransactionTotalTaxNetAmount>0</TransactionTotalTaxNetAmount>', ''));
    const withVoid = event.replace('</TransactionDetailGroup>', `${line.replace('status="normal"', 'status="cancel"')}</TransactionDetailGroup>`);
    expect(parse(withVoid).transactions[0]?.lines).toEqual(expect.arrayContaining([expect.objectContaining({ voided: true, amount_minor: 1000 })]));
    expect(parse(withVoid).transactions[0]?.total_minor).toBe(1050);
  });

  it("rejects unknown schemas, unbounded details, sensitive payloads and malformed XML without reflecting source text", () => {
    expect(readStrictNaxmlJournal(wrap(event).replace('version="3.4"', 'version="3.5"'), 'x')).toMatchObject({ transactions: [], problem: expect.any(String) });
    expect(readStrictNaxmlJournal(wrap(event).replace('version="3.4"', 'version="3.5" version="3.4"'), 'x').transactions).toEqual([]);
    expect(readStrictNaxmlJournal(wrap(event).replace('<SaleEvent>', '<other:SaleEvent>').replace('</SaleEvent>', '</other:SaleEvent>'), 'x').transactions).toEqual([]);
    refused(event.replace('</TenderInfo>', '<Authorization><AccountNumber>SECRET-CARD</AccountNumber></Authorization></TenderInfo>'));
    const excess = event.replace(line, line.repeat(301));
    refused(excess);
    const malformed = readStrictNaxmlJournal('<!DOCTYPE x><NAXML-POSJournal>', 'x');
    expect(malformed).toMatchObject({ transactions: [], problem: expect.any(String) });
    expect(malformed.problem).not.toContain('<!DOCTYPE');
    expect(parse(event.replace('Fixture item', '&invented;')).problem).not.toBeNull();
  });

  it.each([
    ['root version alias', (xml: string) => xml.replace('version="3.4"', 'version="3.5" x:version="3.4"')],
    ['root namespace alias', (xml: string) => xml.replace('version="3.4"', 'version="3.4" x:xmlns="http://www.naxml.org/POSBO/Vocabulary/2003-10-16"')],
    ['root prototype setter', (xml: string) => xml.replace('version="3.4"', 'version="3.4" __proto__="synthetic"')],
    ['line status alias', (xml: string) => xml.replace('status="normal"', 'status="normal" x:status="normal"')],
    ['line prototype setter', (xml: string) => xml.replace('status="normal"', 'status="normal" __proto__="synthetic"')],
    ['grand direction alias', (xml: string) => xml.replace('direction="Collected"', 'direction="Refunded" x:direction="Collected"')],
    ['tender direction alias', (xml: string) => xml.replace('<TenderAmount>', '<TenderAmount x:direction="Collected">')],
    ['source code format alias', (xml: string) => xml.replace('<ItemLine>', '<ItemLine><ItemCode><POSCodeFormat format="bad" x:format="upcA"/><POSCode>12</POSCode></ItemCode>')]
  ])("quarantines the whole document for raw %s before namespace/prototype attribute loss", (_name, mutate) => {
    const xml = mutate(wrap(event + event.replace('42</EventSequenceID>', '43</EventSequenceID>')));
    const result = readStrictNaxmlJournal(xml, 'alias.xml');
    expect(result.transactions).toEqual([]);
    expect(result.problem).toMatch(/^strict-v1:/u);
  });

  it("preserves the exact known default namespace without accepting prefixed element aliases", () => {
    const xml = wrap(event).replace('version="3.4"', 'version="3.4" xmlns="http://www.naxml.org/POSBO/Vocabulary/2003-10-16"');
    expect(readStrictNaxmlJournal(xml, 'namespaced.xml').problem).toBeNull();
    expect(readStrictNaxmlJournal(xml.replace('<RegisterID>', '<x:RegisterID>').replace('</RegisterID>', '</x:RegisterID>'), 'x').transactions).toEqual([]);
  });

  it.each([
    'version="3.5" x:version="3.4" __proto__="<"',
    'version="3.5" x:version="3.4" __proto__=\'<\'',
    'version="3.4" xmlns="<"',
    'version="3.5" x:version="3.4" __proto__=">"',
    'version="3.4" status="unfinished',
    'version="3.4" format="a<fake/>b"'
  ])("inspects malformed quoted root attributes instead of skipping them: %s", (attributes) => {
    const xml = wrap(event + event.replace('42</EventSequenceID>', '43</EventSequenceID>')).replace('version="3.4"', attributes);
    expect(readStrictNaxmlJournal(xml, 'quoted-markup.xml')).toMatchObject({ transactions: [], problem: expect.stringMatching(/^strict-v1:/u) });
  });

  it("does not mistake comments or CDATA text for semantic element or attribute aliases", () => {
    const source = wrap(event.replace('Fixture item', '<![CDATA[<x:not-an-element>]]>'))
      .replace('<JournalReport>', '<!-- <fake x:version="1" __proto__="<"> --><?test synthetic?><JournalReport>');
    const parsed = readStrictNaxmlJournal(source, 'text-only.xml');
    expect(parsed.problem).toBeNull();
    expect(parsed.transactions[0]?.lines[0]?.description).toBe('<x:not-an-element>');
  });
});
