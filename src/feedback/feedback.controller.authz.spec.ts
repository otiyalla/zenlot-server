import { ForbiddenException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { FeedbackController } from './feedback.controller';
import { FeedbackService } from './feedback.service';
import { AuthenticatedRequest } from '../user/interfaces/authenticated-request.interface';

describe('FeedbackController authorization', () => {
  const feedbackService = {
    updateFeedbackStatus: jest.fn(),
    getFeedbackByUser: jest.fn(),
  } as unknown as FeedbackService;

  const allowedId = '3f1c2a9e-5b7d-4c1e-9a2b-6d8e0f4a1b2c';
  const unlistedId = '013df653-c69e-4d18-aad1-ed294ab44a39';
  const controller = new FeedbackController(
    feedbackService,
    new ConfigService({ ADMIN_USER_MANAGEMENT_ADMIN_IDS: allowedId }),
  );

  beforeEach(() => jest.clearAllMocks());

  it.each([
    ['trader', unlistedId, 'trader'],
    ['allowlisted trader', allowedId, 'trader'],
    ['unlisted stored admin', unlistedId, 'admin'],
  ])('rejects a %s updating feedback status', async (_name, id, role) => {
    await expect(
      controller.updateFeedbackStatus('feedback-1', { status: 'closed' }, {
        user: { id, role },
      } as unknown as AuthenticatedRequest),
    ).rejects.toBeInstanceOf(ForbiddenException);
    // eslint-disable-next-line @typescript-eslint/unbound-method
    expect(feedbackService.updateFeedbackStatus).not.toHaveBeenCalled();
  });

  it('allows an allowlisted admin to update feedback status', async () => {
    await controller.updateFeedbackStatus('feedback-1', { status: 'closed' }, {
      user: { id: allowedId, role: 'admin' },
    } as unknown as AuthenticatedRequest);

    // eslint-disable-next-line @typescript-eslint/unbound-method
    expect(feedbackService.updateFeedbackStatus).toHaveBeenCalledWith(
      'feedback-1',
      'closed',
    );
  });

  it('preserves self-service feedback reads for traders', async () => {
    await controller.getUserFeedback({
      user: { id: 'owner-1', role: 'trader' },
    } as unknown as AuthenticatedRequest);
    // eslint-disable-next-line @typescript-eslint/unbound-method
    expect(feedbackService.getFeedbackByUser).toHaveBeenCalledWith('owner-1');
  });
});
