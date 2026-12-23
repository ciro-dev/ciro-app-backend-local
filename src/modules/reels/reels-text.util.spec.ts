import { Types } from 'mongoose';
import { withCurrentCiroIds } from './reels-text.util';

describe('withCurrentCiroIds', () => {
  const saraId = new Types.ObjectId();
  const omarId = new Types.ObjectId();

  it('shows the current ciroId in the mentions and the description', () => {
    const result = withCurrentCiroIds(
      {
        description: 'With @sara and @Sara, thanks @omar!',
        mentions: [
          { userId: saraId, ciroId: 'sara' },
          { userId: omarId, ciroId: 'omar' },
        ],
      },
      new Map([
        [saraId.toString(), 'sara_new'],
        [omarId.toString(), 'omar'],
      ]),
    );

    expect(result).toEqual({
      description: 'With @sara_new and @sara_new, thanks @omar!',
      mentions: [
        { userId: saraId.toString(), ciroId: 'sara_new' },
        { userId: omarId.toString(), ciroId: 'omar' },
      ],
    });
  });

  it('leaves unresolved @text and longer ids that start the same alone', () => {
    const { description } = withCurrentCiroIds(
      {
        description: '@sara @sara_2 @nobody',
        mentions: [{ userId: saraId, ciroId: 'sara' }],
      },
      new Map([[saraId.toString(), 'renamed']]),
    );

    expect(description).toBe('@renamed @sara_2 @nobody');
  });

  it('follows the user, not the text, when two users swapped ids', () => {
    const { description } = withCurrentCiroIds(
      {
        description: '@sara @omar',
        mentions: [
          { userId: saraId, ciroId: 'sara' },
          { userId: omarId, ciroId: 'omar' },
        ],
      },
      new Map([
        [saraId.toString(), 'omar'],
        [omarId.toString(), 'sara'],
      ]),
    );

    expect(description).toBe('@omar @sara');
  });

  it('keeps the stored ciroId when the account is gone', () => {
    const result = withCurrentCiroIds(
      {
        description: 'Hi @sara',
        mentions: [{ userId: saraId, ciroId: 'sara' }],
      },
      new Map(),
    );

    expect(result).toEqual({
      description: 'Hi @sara',
      mentions: [{ userId: saraId.toString(), ciroId: 'sara' }],
    });
  });
});
