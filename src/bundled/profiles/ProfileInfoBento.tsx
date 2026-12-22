import { SurfaceButton } from "../../shared/design-system/ui/SurfaceButton";
import { useId, type ReactNode } from "react";
import { useClockPreference } from "../../shared/clock-preference";
import { profileTimeZone } from "../../features/profiles/local-time";
import { ProfileLocalTime } from "../../features/profiles/ProfileLocalTime";
import {
  AtIcon,
  GlobeIcon,
  ClockIcon,
  CopyIcon,
} from "../../shared/design-system/icons";
import { CopyLabel, useCopyFeedback } from "../../shared/CopyFeedback";
import { writeClipboardText } from "../../shared/clipboard";
import styles from "./ProfileInfoBento.module.css";
import { InlineHeader } from "../../shared/design-system/ui/Header";

function CopyTile({
  label,
  value,
  icon,
}: {
  label: string;
  value: string;
  icon: ReactNode;
}) {
  const valueId = useId();
  const { copy, copied, failed, status } = useCopyFeedback({
    reportsRefusal: true,
  });
  return (
    <div>
      <SurfaceButton
        type="button"
        className={`${styles.tile} ${styles.copyTile}`}
        aria-describedby={valueId}
        aria-label={`Copy ${label.toLowerCase()}`}
        onClick={() => void copy(() => writeClipboardText(value))}
      >
        <span className={styles.icon}>{icon}</span>
        <span className={styles.content}>
          <span className={styles.label}>
            <span className="text-body">{label}</span>
          </span>
          <span id={valueId} className={`${styles.value} text-body-sm`}>
            {value}
          </span>
        </span>
        <span
          className={styles.copyAction}
          data-idle={(!copied && !failed) || undefined}
        >
          <CopyLabel
            label="Copy"
            icon={<CopyIcon size={16} aria-hidden="true" />}
            copied={copied}
            failed={failed}
          />
        </span>
      </SurfaceButton>
      {status}
    </div>
  );
}

function ProfileTimeRows({ timeZone }: { timeZone: string | undefined }) {
  const { localTimeDetails } = useClockPreference();
  const zone = profileTimeZone(timeZone);
  if (!zone) return null;
  return (
    <>
      {localTimeDetails && (
        <div className={styles.tile}>
          <span className={styles.icon} aria-hidden="true">
            <GlobeIcon size={24} />
          </span>
          <span className="sr-only">Time zone</span>
          <span className="text-body-sm">{zone.replaceAll("_", " ")}</span>
        </div>
      )}
      <div className={styles.tile}>
        <span className={styles.icon} aria-hidden="true">
          <ClockIcon size={24} />
        </span>
        <span className="sr-only">Local time</span>
        <ProfileLocalTime
          timeZone={zone}
          className="text-body-sm"
          inlineDetails
        />
      </div>
    </>
  );
}

export function ProfileInfoBento({
  ownerRow,
  publicKeyRow,
  username,
  about,
  timeZone,
}: {
  ownerRow?: ReactNode;
  publicKeyRow?: ReactNode;
  username: string | undefined;
  about: string | undefined;
  timeZone: string | undefined;
}) {
  if (
    !publicKeyRow &&
    !username &&
    !about?.trim() &&
    !profileTimeZone(timeZone)
  )
    return null;
  return (
    <section className={styles.grid} aria-label="Profile information">
      <section aria-label="About">
        <InlineHeader title="About" />
        {about?.trim() && (
          <p className={`text-body ${styles.about}`}>{about}</p>
        )}
        <div className={styles.aboutFacts}>
          {username && (
            <CopyTile
              label="Username"
              value={username.replace(/^@/, "")}
              icon={<AtIcon size={24} />}
            />
          )}
          {ownerRow}
          <ProfileTimeRows timeZone={timeZone} />
          {publicKeyRow}
        </div>
      </section>
    </section>
  );
}
