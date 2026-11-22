import qrcode from 'qrcode-generator';

const url = new URL(process.argv[2]);
if (url.protocol !== 'http:' || url.username || url.password || url.search || url.hash) {
  throw new Error('Expected a local HTTP address.');
}

const code = qrcode(0, 'M');
code.addData(url.href, 'Byte');
code.make();
const cell = process.argv[3] === '5' ? 5 : 8;
process.stdout.write(code.createDataURL(cell, cell * 4).split(',')[1]);
