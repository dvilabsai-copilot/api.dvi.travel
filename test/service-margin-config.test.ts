import assert from 'node:assert/strict';
import test from 'node:test';
import { calculateDateWiseServiceMargins, validateServiceMarginConfig, resolveServiceMargin, serviceMarginAmounts, serviceDate, DEFAULT_SERVICE_MARGIN_CONFIG } from '../src/modules/settings/global-settings/service-margin-config';
const fallback = { percentage: 7, gstIncluded: true, gstPercentage: 5 };
const rate = { percentage: 10, gstIncluded: false, gstPercentage: 5 };
const rule = { fromDate: '2027-01-02', toDate: '2027-02-01', ...rate };
const cfg = (hotelRules: unknown[] = [rule], transportRules: unknown[] = [rule]) => validateServiceMarginConfig({ transportDefault: DEFAULT_SERVICE_MARGIN_CONFIG.transportDefault, hotelRules, transportRules });
test('inclusive date boundaries and hotel fallback', () => {
  const c=cfg(); for(const day of ['2027-01-02','2027-01-15','2027-02-01']) assert.deepEqual(resolveServiceMargin(c,'hotel',day,fallback),rate);
  for(const day of ['2027-01-01','2027-02-02']) assert.deepEqual(resolveServiceMargin(c,'hotel',day,fallback),fallback);
});
test('transport rules independent of hotel and default zero', () => {
  const c=cfg([]); assert.deepEqual(resolveServiceMargin(c,'transport','2027-01-02',fallback),rate); assert.equal(resolveServiceMargin(c,'transport','2027-02-02',fallback).percentage,0); assert.equal(resolveServiceMargin(c,'hotel','2027-01-02',fallback).percentage,7);
});
test('explicit zero rule overrides fallback',()=>assert.equal(resolveServiceMargin(cfg([{...rule,percentage:0}]),'hotel','2027-01-02',fallback).percentage,0));
test('overlap includes common endpoint, adjacent non-overlap accepted',()=>{
  assert.throws(()=>cfg([rule,{...rule,fromDate:'2027-02-01',toDate:'2027-02-03'}]),/overlap/);
  const c=cfg([{...rule,fromDate:'2027-02-02',toDate:'2027-02-03',percentage:15},rule]); assert.equal(c.hotelRules[0].fromDate,'2027-01-02'); assert.equal(resolveServiceMargin(c,'hotel','2027-02-02',fallback).percentage,15);
});
test('invalid dates including leap days, reversed dates, invalid numbers and coercion',()=>{
  for(const d of ['2027-02-29','2027-04-31','2027-1-02','2027-01-01T00:00:00Z','0000-01-01']) assert.throws(()=>serviceDate(d));
  assert.equal(serviceDate('2028-02-29'),'2028-02-29');
  assert.throws(()=>cfg([{...rule,fromDate:'2027-03-01'}]));
  for(const v of [-1,101,NaN,Infinity,'10',null,10.001]) assert.throws(()=>cfg([{...rule,percentage:v}]));
  assert.throws(()=>cfg([{...rule,gstIncluded:'false'}])); assert.throws(()=>cfg([{...rule,gstPercentage:6}]));
  assert.throws(()=>validateServiceMarginConfig(null));
});
test('excluded GST and included GST preserve the margin base',()=>{
  assert.deepEqual(serviceMarginAmounts(11000,rate),{base:11000,marginAmount:1100,marginGstAmount:55,sellingPrice:12155});
  assert.deepEqual(serviceMarginAmounts(1050,{...rate,gstIncluded:true}),{base:1050,marginAmount:100,marginGstAmount:5,sellingPrice:1155});
  assert.deepEqual(serviceMarginAmounts(123.45,{...rate,percentage:0}),{base:123.45,marginAmount:0,marginGstAmount:0,sellingPrice:123.45});
});
test('cross-period dates calculate from each authoritative daily base',()=>{
  const c=cfg([],[rule,{...rule,fromDate:'2027-02-02',toDate:'2027-02-10',percentage:15}]);
  const a=serviceMarginAmounts(1000,resolveServiceMargin(c,'transport','2027-02-01',fallback));
  const b=serviceMarginAmounts(2000,resolveServiceMargin(c,'transport','2027-02-02',fallback));
  assert.equal(a.marginAmount+b.marginAmount,400); assert.equal(a.sellingPrice+b.sellingPrice,3420);
});
test('round half up and reject invalid service cost',()=>{
  assert.equal(serviceMarginAmounts(0.05,rate).marginAmount,0.01); assert.throws(()=>serviceMarginAmounts(-1,rate)); assert.throws(()=>serviceMarginAmounts(Infinity,rate));
});

 test('hotel nights spanning rules reconcile net margin and GST without compounding', () => {
  const config = cfg([rule, {...rule, fromDate: '2027-02-02', toDate: '2027-02-10', percentage: 20, gstIncluded: true}]);
  const days = [{date: '2027-02-01', baseAmount: 1000}, {date: '2027-02-02', baseAmount: 2000}];
  const result = calculateDateWiseServiceMargins(config, 'hotel', days, fallback);
  assert.equal(result.baseAmount, 3000);
  assert.equal(result.sellingPrice, 3505);
  assert.equal(result.marginAmount + result.marginGstAmount, 505);
  assert.deepEqual(calculateDateWiseServiceMargins(config, 'hotel', days, fallback), result);
});
