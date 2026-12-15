import { Avatar } from "../shared/design-system/ui/Avatar";
import { MESSAGE_AVATAR } from "../shared/theme/message-density";
import type {
  MessageAvatarSize,
  MessageDensity,
} from "../shared/theme/service";
import styles from "./AppearanceAvatarPreview.module.css";

/** A sample message with the person's own picture at the chosen size. */
export function AppearanceAvatarPreview({
  size,
  density,
  name,
  picture,
}: {
  size: MessageAvatarSize;
  density: MessageDensity;
  name: string;
  picture: string | undefined;
}) {
  return (
    <figure className={styles.preview} aria-hidden="true">
      <div className={styles.message} data-message-density={density} inert>
        <span className={styles.avatar}>
          <Avatar
            src={picture}
            alt=""
            fallback={name}
            size={MESSAGE_AVATAR[size]}
          />
        </span>
        <div className={styles.body}>
          <span className={`${styles.name} text-body-sm font-medium`}>
            {name}
          </span>
          <p className={`${styles.text} text-message`}>
            This is how your picture appears beside your messages.
          </p>
        </div>
      </div>
    </figure>
  );
}
