"use client";

import { Fragment } from "react";

import AccountBar from "@/components/AccountBar";
import JoinMeeting from "@/components/JoinMeeting";
import MediaNotice from "@/components/MediaNotice";
import NewMeeting from "@/components/NewMeeting";
import classes from "@/styles/pages/callReadyPage.module.scss";

export default function HomePage() {
  return (
    <Fragment>
      <MediaNotice />
      <AccountBar />
      <div className={classes.layout}>
        <JoinMeeting />
        <NewMeeting />
      </div>
    </Fragment>
  );
}
