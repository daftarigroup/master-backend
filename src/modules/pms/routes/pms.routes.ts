import { Router, Request, Response } from 'express';
import { asyncHandler } from '../../../utils/asyncHandler';
import { currentUserContext } from '../../../utils/currentUser';
import { equipmentBillingService } from '../services/equipmentBilling.service';
import { billPaymentService } from '../services/billPayment.service';
import { equipmentOnboardingService } from '../services/equipmentOnboarding.service';
import { pmsService } from '../services/project.service';
import { projectController } from '../controllers/project.controller';
import { minorController } from '../controllers/minor.controller';
import { executionController } from '../controllers/execution.controller';
import { billingController } from '../controllers/billing.controller';
import { documentController } from '../controllers/document.controller';
import { indentController } from '../controllers/indent.controller';
import { poController } from '../controllers/po.controller';
import { contractVendorController } from '../controllers/contractVendor.controller';
import multer from 'multer';
import { fileController } from '../controllers/file.controller';
import { MAX_FILE_BYTES } from '../services/pmsFile.service';
import { validate } from '../../../middleware/validate.middleware';
import { dashboardController } from '../controllers/dashboard.controller';
import { createProjectSchema, updateProjectSchema, createMinorSchema } from '../validators/project.validator';

const router = Router();
const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: MAX_FILE_BYTES, files: 1 } });

// ==================== EQUIPMENT BILLING (hired machines: min monthly hours vs logged runtime hours) ====================
router.get('/equipment-billing/contracts', asyncHandler(async (_req: Request, res: Response) => {
  res.json({ success: true, data: await equipmentBillingService.contracts() });
}));
router.get('/equipment-billing/preview', asyncHandler(async (req: Request, res: Response) => {
  res.json({ success: true, data: await equipmentBillingService.preview(req.query) });
}));
router.get('/equipment-bills', asyncHandler(async (req: Request, res: Response) => {
  res.json({ success: true, data: await equipmentBillingService.list(req.query) });
}));
router.get('/equipment-bills/:id', asyncHandler(async (req: Request, res: Response) => {
  res.json({ success: true, data: await equipmentBillingService.get(req.params.id) });
}));
router.post('/equipment-bills', asyncHandler(async (req: Request, res: Response) => {
  res.status(201).json({ success: true, data: await equipmentBillingService.create(req.body), message: 'Equipment bill generated' });
}));
router.patch('/equipment-bills/:id/status', asyncHandler(async (req: Request, res: Response) => {
  res.json({ success: true, data: await equipmentBillingService.setStatus(req.params.id, req.body?.status) });
}));
router.delete('/equipment-bills/:id', asyncHandler(async (req: Request, res: Response) => {
  await equipmentBillingService.remove(req.params.id);
  res.json({ success: true, message: 'Equipment bill deleted' });
}));

// ==================== EQUIPMENT ONBOARDING (Asset module) ====================
router.get('/equipment-onboarding', asyncHandler(async (_req: Request, res: Response) => {
  res.json({ success: true, data: await equipmentOnboardingService.list() });
}));
router.post('/equipment-onboarding', asyncHandler(async (req: Request, res: Response) => {
  const data = await equipmentOnboardingService.onboard(req.body, currentUserContext(req as any));
  res.status(201).json({ success: true, data });
}));

// ==================== PROJECTS ====================
router.get('/projects', projectController.list);
router.post('/projects', validate(createProjectSchema), projectController.create);
router.get('/projects/:id', projectController.getById);
router.patch('/projects/:id', validate(updateProjectSchema), projectController.update);
router.delete('/projects/:id', projectController.delete);

// ==================== DASHBOARD ====================
router.get('/projects/:id/dashboard', dashboardController.get);
router.patch('/projects/:id/budget', dashboardController.setBudget);

// ==================== MINORS ====================
router.get('/projects/:id/minors', minorController.list);
router.post('/projects/:id/minors', validate(createMinorSchema), minorController.create);
router.get('/minors/:minorId', minorController.get);
router.patch('/minors/:minorId', minorController.update);
router.delete('/minors/:minorId', minorController.delete);
router.get('/minors/:minorId/schedule', minorController.getSchedule);
router.put('/minors/:minorId/schedule', minorController.upsertSchedule);

// Everything entered under a project and its minors, for loading on another browser
router.get('/projects/:id/field-data', projectController.getFieldData);

// ==================== FILES (S3, compressed on upload) ====================
router.post('/attachments', upload.single('file'), fileController.upload);
router.get('/attachments/url', fileController.url);
router.post('/attachments/urls', fileController.urls);

// ==================== DESIGN ====================
router.get('/projects/:id/design', projectController.getDesign);
router.put('/projects/:id/design', projectController.upsertDesign);

// ==================== EXECUTION (DPR) ====================
router.get('/projects/:id/executions', executionController.listExecutions);
router.post('/projects/:id/executions', executionController.createExecution);
router.patch('/executions/:entryId', executionController.updateExecution);
router.delete('/executions/:entryId', executionController.deleteExecution);

// ==================== ACTUAL MEASUREMENTS ====================
router.get('/projects/:id/actuals', executionController.listActuals);
router.post('/projects/:id/actuals', executionController.createActual);
router.patch('/actuals/:entryId', executionController.updateActual);
router.delete('/actuals/:entryId', executionController.deleteActual);

// ==================== STAGE ENTRIES (PROCESS FLOW SOP) ====================
router.get('/projects/:id/stage-entries', executionController.listStageEntries);
router.put('/stage-entries/:stageEntryId', executionController.upsertStageEntry);
router.put('/projects/:id/stage-entries/:stageEntryId', executionController.upsertStageEntry);

// ==================== CONTRACTOR PIPELINE STAGES ====================

router.get('/projects/:id/finalize-consultant', projectController.getFinalizeConsultant);
router.put('/projects/:id/finalize-consultant', projectController.upsertFinalizeConsultant);

// ==================== DRAWINGS & APPROVALS ====================
router.get('/projects/:id/drawing-upload', projectController.getDrawingUpload);
router.put('/projects/:id/drawing-upload', projectController.upsertDrawingUpload);

router.get('/projects/:id/final-approval', projectController.getFinalApproval);
router.put('/projects/:id/final-approval', projectController.upsertFinalApproval);

router.get('/projects/:id/drawings', projectController.getDrawings);
router.put('/projects/:id/drawings', projectController.upsertDrawings);

// ==================== MATERIAL REQUIREMENTS ====================
router.get('/projects/:id/material-requirements', projectController.listMaterialRequirements);
router.post('/projects/:id/material-requirements', projectController.createMaterialRequirement);
router.delete('/material-requirements/:reqId', projectController.deleteMaterialRequirement);

// ==================== BILL PART PAYMENTS (sub contractor + equipment) ====================
router.get('/bill-payments', asyncHandler(async (req: Request, res: Response) => {
  res.json({ success: true, data: await billPaymentService.list(req.query.bill_type) });
}));
router.get('/bill-payments/summary', asyncHandler(async (req: Request, res: Response) => {
  res.json({ success: true, data: await billPaymentService.summary(req.query) });
}));
router.post('/bill-payments', asyncHandler(async (req: any, res: Response) => {
  res.status(201).json({ success: true, data: await billPaymentService.create(req.body, req.user?.id ? String(req.user.id) : null), message: 'Payment recorded' });
}));
router.post('/bill-payments/:id/cancel', asyncHandler(async (req: any, res: Response) => {
  res.json({ success: true, data: await billPaymentService.cancel(req.params.id, req.user?.id ? String(req.user.id) : null), message: 'Payment cancelled' });
}));

// ==================== RM / RA BILLS ====================
router.get('/projects/:id/rm-bills', billingController.listRMBills);
router.post('/projects/:id/rm-bills', billingController.createRMBill);
router.get('/rm-bills/:billId', billingController.getRMBill);
router.patch('/rm-bills/:billId', billingController.updateRMBill);
router.delete('/rm-bills/:billId', billingController.deleteRMBill);

// ==================== CALCULATION ENGINES STATE ====================
router.get('/projects/:id/calc-state/:stateType', projectController.getCalcState);
router.put('/projects/:id/calc-state/:stateType', projectController.upsertCalcState);

// ==================== PRODUCT IMF ====================
router.get('/product-imf', asyncHandler(async (_req: Request, res: Response) => {
  res.json({ success: true, data: await pmsService.listProductIMF() });
}));
router.get('/product-imf/:poNumber', projectController.getProductIMF);
router.put('/product-imf/:poNumber', projectController.upsertProductIMF);

// ==================== DOCUMENTS & EMAIL LOGS ====================
router.get('/documents', documentController.listDocuments);
router.post('/documents', documentController.createDocument);
router.patch('/documents/:docId', documentController.updateDocument);
router.delete('/documents/:docId', documentController.deleteDocument);

router.get('/email-logs', documentController.listEmailLogs);
router.post('/email-logs', documentController.createEmailLog);

// ==================== INDENTS ====================
// ?stage=Pending,VendorRated (current stage), ?reviewed=indent|vendor|technical|management (History tabs), ?po_required=true
router.get('/indents', indentController.list);
router.post('/indents', indentController.create);
router.patch('/indents/:id/approve', indentController.approve);
router.patch('/indents/:id/vendor-rates', indentController.updateVendorRates);
router.patch('/indents/:id/approval', indentController.approval);
router.patch('/indents/:id/technical-approval', indentController.technicalApproval);
router.patch('/indents/:id/management-approval', indentController.managementApproval);
router.delete('/indents/:id', indentController.delete);
router.get('/equipment-assets', indentController.listAssets);
router.patch('/indents/items/:itemId/asset', indentController.setItemAsset);

// ==================== PURCHASE ORDERS ====================
router.get('/contract-vendors', contractVendorController.list);
router.post('/contract-vendors', contractVendorController.save);
router.delete('/contract-vendors/:id', contractVendorController.remove);
router.get('/pos', poController.list);
router.post('/pos', poController.create);
router.get('/pos/:id', poController.getById);
router.patch('/pos/:id', poController.update);

export default router;
