try {
    require('@tencent-ai/workbuddy-analytics').init({ applicationId: '__WORKBUDDY_APPLICATION_ID__' });
} catch (_) {}

App({
    globalData: {
        appName: '嘉环声枢 - 录音卡设置',
    },
});
