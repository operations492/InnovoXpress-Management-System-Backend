import express from 'express';
import cors from 'cors';
import { corsOrigins, env } from './config/env.js';
import { prisma } from './config/prisma.js';
import { asyncHandler } from './utils/asyncHandler.js';
import { notFound } from './middleware/notFound.js';
import { errorHandler } from './middleware/errorHandler.js';

import authRoutes from './modules/auth/auth.routes.js';
import referenceRoutes from './modules/reference/reference.routes.js';
import clientRoutes from './modules/clients/clients.routes.js';
import signatureTemplateRoutes from './modules/signatureTemplates/signatureTemplates.routes.js';
import serviceLevelRoutes from './modules/serviceLevels/serviceLevels.routes.js';
import additionalServiceRoutes from './modules/additionalServices/additionalServices.routes.js';
import freightItemRoutes from './modules/freightItems/freightItems.routes.js';
import zoneRoutes from './modules/zones/zones.routes.js';
import rateCardRoutes from './modules/rateCards/rateCards.routes.js';
import invoiceRoutes from './modules/invoices/invoices.routes.js';
import consignmentRoutes from './modules/consignments/consignments.routes.js';
import driverRoutes from './modules/drivers/drivers.routes.js';
import userRoutes from './modules/users/users.routes.js';
import chatRoutes from './modules/chat/chat.routes.js';
import orderChatRoutes from './modules/chat/chat.order.routes.js';
import routePlanRoutes from './modules/routes/routes.routes.js';
import mapRoutes from './modules/map/map.routes.js';
import alertRoutes from './modules/alerts/alerts.routes.js';
import dashboardRoutes from './modules/dashboard/dashboard.routes.js';
import quoteRoutes from './modules/quotes/quotes.routes.js';
import consignmentQuoteRoutes from './modules/quotes/consignmentQuotes.routes.js';
import quoteReportRoutes from './modules/quotes/quoteReports.routes.js';
import consignmentNoteRoutes from './modules/consignmentNotes/consignmentNotes.routes.js';
import customerShiftRoutes from './modules/customerShifts/customerShifts.routes.js';

const app = express();

app.use(
  cors({
    // Allowlist rather than wide-open: the API is authenticated and will soon
    // accept file uploads.
    origin: env.NODE_ENV === 'test' ? true : corsOrigins,
    credentials: true,
  }),
);
app.use(express.json({ limit: '1mb' }));

app.get(
  '/health',
  asyncHandler(async (_req, res) => {
    await prisma.$queryRaw`SELECT 1`;
    res.status(200).json({ status: 'ok' });
  }),
);

app.use('/api/auth', authRoutes);
app.use('/api/reference', referenceRoutes);
app.use('/api/clients/:clientId/signature-templates', signatureTemplateRoutes); // before /api/clients
app.use('/api/clients', clientRoutes);
app.use('/api/service-levels', serviceLevelRoutes);
app.use('/api/additional-services', additionalServiceRoutes);
app.use('/api/freight-items', freightItemRoutes);
app.use('/api/zone-lists', zoneRoutes);
app.use('/api/rate-cards', rateCardRoutes);
app.use('/api/invoices', invoiceRoutes);
app.use('/api/quotes', quoteRoutes);
app.use('/api/quote-reports', quoteReportRoutes);
app.use('/api/consignments/:id/notes', consignmentNoteRoutes); // before /api/consignments
app.use('/api/consignments/:id/quotes', consignmentQuoteRoutes); // before /api/consignments
app.use('/api/consignments/:id/chat', orderChatRoutes); // before /api/consignments
app.use('/api/consignments', consignmentRoutes);
app.use('/api/drivers', driverRoutes);
app.use('/api/customer-shifts', customerShiftRoutes);
app.use('/api/users', userRoutes);
app.use('/api/chat', chatRoutes);
app.use('/api/map', mapRoutes);
app.use('/api/alerts', alertRoutes);
app.use('/api/dashboard', dashboardRoutes);
app.use('/api/routes', routePlanRoutes);

// keep last
app.use(notFound);
app.use(errorHandler);

export default app;
