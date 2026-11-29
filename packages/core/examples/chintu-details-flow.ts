import { chintuDetailsForm } from '../src/chintu-details-form';
import { compileWhatsAppForm } from '../src/whatsapp-flow-form';

console.log(JSON.stringify(compileWhatsAppForm(chintuDetailsForm), null, 2));
