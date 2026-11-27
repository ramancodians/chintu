import { file, serve } from 'bun';
import page from './index.html';

const contact = file(new URL('./chintu-ai.vcf', import.meta.url));
const preview = serve({
  hostname: '127.0.0.1',
  port: 6173,
  routes: {
    '/': page,
    '/chintu-ai.vcf': () => new Response(contact, {
      headers: {
        'Content-Type': 'text/vcard; charset=utf-8',
        'Content-Disposition': 'attachment; filename="chintu-ai.vcf"',
      },
    }),
  },
});

console.log(`Chintu preview running at ${preview.url}`);
