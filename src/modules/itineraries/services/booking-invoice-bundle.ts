import { ConflictException, NotFoundException } from '@nestjs/common';
import { PrismaService } from '../../../prisma.service';
import PDFDocument from 'pdfkit';
import { PDFDocument as PDFMerger } from 'pdf-lib';
import * as QRCode from 'qrcode';
import * as fs from 'fs';
import * as path from 'path';
import { confirmedHotelInvoiceAmounts } from './confirmed-hotel-profit-invoice-data';
import { getConfirmedHotelCatalogId } from '../utils/confirmed-hotel-catalog-id.util';
import { loadConfirmedAddonInvoiceSections } from './confirmed-addon-invoice';

type Item = { label: string; paise: number | null };
function money(n: number) { return 'INR ' + (n / 100).toLocaleString('en-IN', { minimumFractionDigits: 2, maximumFractionDigits: 2 }); }
function cents(n: number) { const v = Math.round(n * 100); if (!Number.isSafeInteger(v) || v < 0) throw new ConflictException('Invalid saved booking amount'); return v; }
function day(d: Date | null) { return d ? d.toISOString().slice(0, 10) : 'Not recorded'; }
// ZIP STORE format; no new dependencies.
function crc32(b: Buffer) { let c = 0xffffffff; for (const v of b) { c ^= v; for (let j = 0; j < 8; j++) c = (c >>> 1) ^ ((c & 1) ? 0xedb88320 : 0); } return (c ^ 0xffffffff) >>> 0; }
export function bookingZip(files: {name: string; data: Buffer}[]): Buffer {
  const local: Buffer[] = [], central: Buffer[] = []; let offset = 0;
  for (const f of files) {
    const name = Buffer.from(f.name), crc = crc32(f.data), size = f.data.length;
    const a = Buffer.alloc(30); a.writeUInt32LE(0x04034b50); a.writeUInt16LE(20,4); a.writeUInt32LE(crc,14); a.writeUInt32LE(size,18); a.writeUInt32LE(size,22); a.writeUInt16LE(name.length,26);
    const b = Buffer.alloc(46); b.writeUInt32LE(0x02014b50); b.writeUInt16LE(20,4); b.writeUInt16LE(20,6); b.writeUInt32LE(crc,16); b.writeUInt32LE(size,20); b.writeUInt32LE(size,24); b.writeUInt16LE(name.length,28); b.writeUInt32LE(offset,42);
    local.push(a,name,f.data); central.push(b,name); offset += a.length + name.length + size;
  }
  const directory = Buffer.concat(central), end = Buffer.alloc(22); end.writeUInt32LE(0x06054b50); end.writeUInt16LE(files.length,8); end.writeUInt16LE(files.length,10); end.writeUInt32LE(directory.length,12); end.writeUInt32LE(offset,16);
  return Buffer.concat([...local,directory,end]);
}
async function loadBookingInvoiceData(prisma: PrismaService, id: number) {
  const data = await prisma.$transaction(async tx => {
    const plan = await tx.dvi_confirmed_itinerary_plan_details.findUnique({where:{confirmed_itinerary_plan_ID:id}});
    if (!plan || plan.deleted || plan.itinerary_cancellation_status) throw new NotFoundException('Active confirmed itinerary not found');
    const p = plan.itinerary_plan_ID;
    const [settings, guest, agent, hotels, vehicles, addons] = await Promise.all([
      tx.dvi_global_settings.findFirst({where:{status:1,deleted:0}}),
      tx.dvi_confirmed_itinerary_customer_details.findFirst({where:{confirmed_itinerary_plan_ID:id,primary_customer:1,deleted:0}}),
      tx.dvi_agent.findUnique({where:{agent_ID:plan.agent_id}}),
      tx.dvi_confirmed_itinerary_plan_hotel_details.findMany({where:{itinerary_plan_id:p,deleted:0,status:{in:[0,1]},hotel_required:1,hotel_cancellation_status:0}}),
      tx.dvi_confirmed_itinerary_plan_vendor_eligible_list.findMany({where:{itinerary_plan_id:p,deleted:0,status:1,itineary_plan_assigned_status:1,cancellation_status:0}}),
      loadConfirmedAddonInvoiceSections(tx,plan),
    ]);
    const hotelIds = [...new Set(hotels.map(getConfirmedHotelCatalogId).filter(n=>n>0))];
    const masters = await tx.dvi_hotel.findMany({where:{hotel_id:{in:hotelIds}},select:{hotel_id:true,hotel_name:true}});
    const types = await tx.dvi_vehicle_type.findMany({where:{vehicle_type_id:{in:vehicles.map(v=>v.vehicle_type_id)}},select:{vehicle_type_id:true,vehicle_type_title:true}});
    const sections: {title:string; code:string; items:Item[]}[] = [
      {title:'Hotel',code:'HTL',items:hotels.filter(h=>[1,3].includes(Number(plan.itinerary_preference))).map(h=>({label:[masters.find(m=>m.hotel_id===getConfirmedHotelCatalogId(h))?.hotel_name || 'Hotel',h.itinerary_route_location,`Check-in ${day(h.hotel_check_in_date || h.itinerary_route_date)}`,`Check-out ${day(h.hotel_check_out_date)}`].filter(Boolean).join(' | '),paise:confirmedHotelInvoiceAmounts(h).salePaise}))},
      {title:'Transport',code:'TRN',items:vehicles.filter(()=>[2,3].includes(Number(plan.itinerary_preference))).map(v=>({label:`${types.find(t=>t.vehicle_type_id===v.vehicle_type_id)?.vehicle_type_title || 'Vehicle'} | ${v.total_vehicle_qty} vehicle(s) | ${plan.arrival_location || ''} to ${plan.departure_location || ''}`,paise:cents(v.vehicle_grand_total)}))},
    ];
    for (const [title,code] of [['Entry Ticket','ENT'],['Guide','GDE'],['Activity','ACT']]) {
      const section=addons.find(s=>s.title===title);
      const items=(section?.rows || []).map(row=>{ const raw=row[row.length-2].replace(/,/g,''); return {label:row.slice(0,-2).join(' | '),paise:/^\d+(\.\d+)?$/.test(raw.trim()) ? cents(Number(raw)) : null}; });
      sections.push({title,code,items});
    }
    return {plan,settings,guest,agent,sections};
  });
  return data;
}
export async function listBookingInvoices(prisma: PrismaService, id: number) {
  const data = await loadBookingInvoiceData(prisma, id);
  return data.sections.filter(s => s.items.length).map(({code,title}) => ({code,title}));
}
export async function generateBookingInvoiceBundle(prisma: PrismaService, id: number, code?: string): Promise<Buffer> {
  const data = await loadBookingInvoiceData(prisma, id);
  const files: {name:string;data:Buffer}[]=[];
  for (const section of data.sections.filter(s=>s.items.length && (!code || code === 'ALL' || s.code === code))) {
    const ref=`DVI-${id}-${section.code}`;
    const qr=await QRCode.toBuffer(`DVI booking draft reference: ${ref}`);
    const doc=new PDFDocument({size:'A4',margin:42,bufferPages:true});
    const chunks:Buffer[]=[]; const done=new Promise<Buffer>((resolve,reject)=>{doc.on('data',c=>chunks.push(Buffer.from(c)));doc.on('end',()=>resolve(Buffer.concat(chunks)));doc.on('error',reject);});
    const logo=path.join(process.cwd(),'public','uploads','logo','dvi-voucher-logo.png');
    const left = 42, right = 553, width = right-left;
    const field = (label: string, value: string, x: number, y: number, w: number) => {
      doc.font('Helvetica').fontSize(8).fillColor('#666666').text(label,x,y,{width:w});
      doc.font('Helvetica-Bold').fontSize(10).fillColor('#111111').text(value,x,y+11,{width:w});
    };
    const rule = (y: number) => { doc.save().strokeColor('#777777').dash(1,{space:2}).moveTo(left,y).lineTo(right,y).stroke().restore(); };
    if(fs.existsSync(logo)) doc.image(logo,left,35,{fit:[90,48]}); else doc.fontSize(18).text('DVI',left,35);
    doc.font('Helvetica-Bold')
  .fontSize(17)
  .fillColor('#111111')
  .text('TAX INVOICE', left, 43, {
    width: width,
    align: 'center',
  });
    doc.font('Helvetica').fontSize(9).text(data.settings?.company_name || 'DVI',385,35,{width:168,align:'right'}).text([data.settings?.company_address,data.settings?.company_pincode].filter(Boolean).join(' '),385,48,{width:168,align:'right'});
    const headerEnd = Math.max(105,doc.y+12);
    doc.font('Helvetica-Bold').fontSize(9).fillColor('#9b285e').text('DRAFT - NOT A TAX INVOICE',left,headerEnd);
    const y = headerEnd+22;
    field('Booking ID',String(data.plan.itinerary_quote_ID || id),left,y,190);
    field('Draft reference',ref,left,y+36,190);
    field('Booking date',day(data.plan.createdon),left,y+72,190);
    field('PAN',data.settings?.company_pan_no || 'Not recorded',245,y,180);
    field('GSTIN',data.settings?.company_gstin_no || 'Not recorded',245,y+36,180);
    field('HSN/SAC',String((section.code === 'HTL' ? data.settings?.hotel_hsn : section.code === 'TRN' ? data.settings?.vehicle_hsn : data.settings?.service_component_hsn) || 'Not recorded'),245,y+72,180);
    field('CIN',data.settings?.company_cin || 'Not recorded',left,y+102,190);
    doc.image(qr,460,y,{width:90});
    doc.font('Helvetica').fontSize(7).fillColor('#666666').text('Booking reference only',450,y+92,{width:103,align:'center'});
    rule(y+132);
    field('Company Name',data.agent?.agent_name || 'Not recorded',left,y+144,240);
    field('Traveller Name',data.guest?.customer_name || 'Not recorded',310,y+144,243);
    field('Travel dates',`${day(data.plan.trip_start_date_and_time)} to ${day(data.plan.trip_end_date_and_time)}`,left,y+184,width);
    rule(y+220);

    const adults = Number(data.plan.total_adult ?? 0);
    const children = Number(data.plan.total_children ?? 0);
    const infants = Number(data.plan.total_infants ?? 0);
    const totalPax = adults + children + infants;

    doc.font('Helvetica-Bold')
      .fontSize(11)
      .fillColor('#111111')
      .text('PASSENGER & ROOM DETAILS', left, y+234, {
        width,
        align: 'center',
      });

    const passengerDetails = [
      ['Adults', adults],
      ['Children', children],
      ['Infants', infants],
      ['Total Pax', totalPax],
      ['Room Count', data.plan.preferred_room_count ?? 0],
      ['Extra Bed', data.plan.total_extra_bed ?? 0],
      ['Child with Bed', data.plan.total_child_with_bed ?? 0],
      ['Child without Bed', data.plan.total_child_without_bed ?? 0],
    ] as const;

    const boxY = y+256;
    const columnWidth = width / 4;

    doc.roundedRect(left, boxY, width, 72, 4)
      .strokeColor('#999999')
      .stroke();

    passengerDetails.forEach(([label, value], index) => {
      const column = index % 4;
      const row = Math.floor(index / 4);

      field(
        label,
        String(value),
        left + column * columnWidth + 10,
        boxY + row * 32 + 8,
        columnWidth - 20,
      );
    });

    rule(y+340);

    doc.font('Helvetica-Bold')
      .fontSize(11)
      .fillColor('#111111')
      .text('PAYMENT BREAKUP', left, y+354, {
        width,
        align: 'center',
      });

    let rowY = y+378;
    for (const item of section.items) {
      doc.font('Helvetica').fontSize(10);
      const h = Math.max(34,doc.heightOfString(item.label,{width:width-145})+20);
      if (rowY+h>710) { doc.addPage(); rowY=42; }
      doc.roundedRect(left,rowY,width,h,4).strokeColor('#999999').stroke();
      doc.fillColor('#111111').text(item.label,left+9,rowY+9,{width:width-145});
      doc.font('Helvetica-Bold').text(item.paise === null ? 'Pending review' : money(item.paise),right-125,rowY+9,{width:115,align:'right'});
      rowY+=h+3;
    }
    if(rowY+115>730) { doc.addPage(); rowY=42; }
    doc.roundedRect(left,rowY,width,32,4).strokeColor('#333333').stroke();
    doc.font('Helvetica-Bold').fontSize(11).text('Saved service total',left+9,rowY+10,{width:230});
    doc.text(section.items.some(item=>item.paise===null) ? 'Pending review' : money(section.items.reduce((a,b)=>a+(b.paise ?? 0),0)),right-180,rowY+10,{width:170,align:'right'});
    rule(rowY+46);
    doc.fontSize(10).text('TERMS & CONDITIONS',left,rowY+54,{width,align:'center'});
    doc.font('Helvetica').fontSize(9).text('Draft for review. Shared itinerary fees, discounts and tax allocation are not included. QR contains a reference only, not GST authentication. Not a travel document or proof of payment.',left,rowY+70,{width});
    const pages=doc.bufferedPageRange();
    for(let i=0;i<pages.count;i++) {
      doc.switchToPage(pages.start+i);
      const oldBottom=doc.page.margins.bottom; doc.page.margins.bottom=0;
      rule(770);
      doc.font('Helvetica').fontSize(8).fillColor('#666666').text([data.settings?.company_name,data.settings?.company_contact_no,data.settings?.company_email_id].filter(Boolean).join(' | '),left,780,{width:300});
      doc.text(`${ref} | Page ${i+1} of ${pages.count}`,350,780,{width:203,align:'right'});
      doc.page.margins.bottom=oldBottom;
    }
    doc.end(); files.push({name:`${section.code}-${id}.pdf`,data:await done});
  }
  if(!files.length) throw new NotFoundException('No active booking services found');
  if (code === 'ALL') {
    const merged = await PDFMerger.create();
    for (const file of files) {
      const source = await PDFMerger.load(file.data);
      const pages = await merged.copyPages(source, source.getPageIndices());
      for (const page of pages) merged.addPage(page);
    }
    return Buffer.from(await merged.save());
  }
  return code ? files[0].data : bookingZip(files);
}
