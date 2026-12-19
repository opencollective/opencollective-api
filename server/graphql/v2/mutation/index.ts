import accountingCategoriesMutations from './AccountingCategoriesMutations';
import accountMutations from './AccountMutations';
import activitySubscriptionsMutations from './ActivitySubscriptionsMutations';
import addedFundsMutations from './AddedFundsMutations';
import agreementMutations from './AgreementMutations';
import applicationMutations from './ApplicationMutations';
import commentMutations from './CommentMutations';
import connectedAccountMutations from './ConnectedAccountMutations';
import contributorInfoMutations from './ContributorInfoMutations';
import conversationMutations from './ConversationMutations';
import createCollectiveMutation from './CreateCollectiveMutation';
import createEventMutation from './CreateEventMutation';
import createFundMutation from './CreateFundMutation';
import createProjectMutation from './CreateProjectMutation';
import emojiReactionMutations from './EmojiReactionMutations';
import expenseMutations from './ExpenseMutations';
import exportRequestMutations from './ExportRequestMutations';
import fiscalHostNoteMutations from './FiscalHostNoteMutations';
import goCardlessMutations from './GoCardlessMutations';
import guestMutations from './GuestMutations';
import hostApplicationMutations from './HostApplicationMutations';
import hostBlockedAccountMutations from './HostBlockedAccountMutations';
import individualMutations from './IndividualMutations';
import kycMutations from './KYCMutations';
import { legalDocumentsMutations } from './LegalDocumentsMutations';
import manualPaymentProviderMutations from './ManualPaymentProviderMutations';
import memberInvitationMutations from './MemberInvitationMutations';
import memberMutations from './MemberMutations';
import oAuthAuthorizationMutations from './OAuthAuthorizationMutations';
import orderMutations from './OrderMutations';
import organizationMutations from './OrganizationMutations';
import paymentMethodMutations from './PaymentMethodMutations';
import payoutMethodMutations from './PayoutMethodMutations';
import { paypalMutations } from './PaypalMutations';
import personalTokenMutations from './PersonalTokenMutations';
import { plaidMutations } from './PlaidMutations';
import platformSubscriptionMutations from './PlatformSubscriptionsMutations';
import rootMutations from './RootMutations';
import socialLinkMutations from './SocialLinkMutations';
import { stripeMutations } from './StripeMutations';
import tagMutations from './TagMutations';
import tierMutations from './TierMutations';
import transactionImportsMutations from './TransactionImportsMutations';
import transactionMutations from './TransactionMutations';
import { transferwiseMutations } from './TransferwiseMutations';
import updateMutations from './UpdateMutations';
import uploadedFileMutations from './UploadedFileMutations';
import vendorMutations from './VendorMutations';
import virtualCardMutations from './VirtualCardMutations';
import webhookMutations from './WebhookMutations';

const mutation = {
  createCollective: createCollectiveMutation,
  createEvent: createEventMutation,
  createFund: createFundMutation,
  createProject: createProjectMutation,
  ...accountMutations,
  ...accountingCategoriesMutations,
  ...addedFundsMutations,
  ...applicationMutations,
  ...commentMutations,
  ...connectedAccountMutations,
  ...conversationMutations,
  ...emojiReactionMutations,
  ...expenseMutations,
  ...exportRequestMutations,
  ...guestMutations,
  ...hostApplicationMutations,
  ...individualMutations,
  ...legalDocumentsMutations,
  ...memberInvitationMutations,
  ...manualPaymentProviderMutations,
  ...memberMutations,
  ...oAuthAuthorizationMutations,
  ...orderMutations,
  ...organizationMutations,
  ...paymentMethodMutations,
  ...payoutMethodMutations,
  ...plaidMutations,
  ...goCardlessMutations,
  ...stripeMutations,
  ...paypalMutations,
  ...transferwiseMutations,
  ...rootMutations,
  ...transactionMutations,
  ...transactionImportsMutations,
  ...updateMutations,
  ...uploadedFileMutations,
  ...virtualCardMutations,
  ...webhookMutations,
  ...activitySubscriptionsMutations,
  ...tierMutations,
  ...personalTokenMutations,
  ...socialLinkMutations,
  ...tagMutations,
  ...agreementMutations,
  ...contributorInfoMutations,
  ...fiscalHostNoteMutations,
  ...hostBlockedAccountMutations,
  ...vendorMutations,
  ...platformSubscriptionMutations,
  ...kycMutations,
};

export default mutation;
